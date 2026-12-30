import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest';
import { randomBytes } from 'node:crypto';
import { hasUWS } from './helpers/real-runtime.js';
import { parseCookies, serializeCookie, createCookies, joinCookieLines } from '../src/runtime/cookies.js';
import { contentDispositionValue } from '../src/runtime/utils/static-headers.js';
import { parseRange } from '../src/runtime/utils/byte-range.js';
import {
	mimeLookup,
	parse_as_bytes,
	parse_origin,
	writeChunkWithBackpressure,
	drainCoalesced,
	drainCoalescedEntry,
	computePressureReason,
	computeTopPublishers,
	nextTopicSeq,
	completeEnvelope,
	wrapBatchEnvelope,
	wrapBatchEnvelopes,
	collapseByCoalesceKey,
	esc,
	isValidWireTopic,
	createScopedTopic,
	createTopicHelperCache,
	isOriginAllowed,
	isAuthOriginAccepted,
	describeUnsafeSameOriginConfig,
	originFromHeaders,
	OriginHeaderError,
	refusedHeaderSetting,
	addressScope,
	createUpgradeAdmission,
	createPollCounter,
	containMetricInstrument,
	isCursorLaneUpgrade,
	CURSOR_LANE_SUBPROTOCOL,
	resolveRequestId,
	createChaosState,
	assert,
	devAssert,
	readAssertionCounts,
	_resetAssertionCountsForTest,
	copyUpgradeUserData,
	RESERVED_UPGRADE_DATA_KEYS
} from '../src/runtime/utils.js';
import { onWritable, stopWaiting } from '../src/runtime/utils/writable-wait.js';
import { envelopePrefix, ENVELOPE_CACHE_MAX } from '../src/runtime/handler/envelope-cache.js';

// - parse_as_bytes ---------------------------------------------------------

describe('parse_as_bytes', () => {
	it('parses plain numbers and valid numeric literals', () => {
		expect(parse_as_bytes('512')).toBe(512);
		expect(parse_as_bytes('0')).toBe(0);
		expect(parse_as_bytes('0B')).toBe(0);
		expect(parse_as_bytes('0KB')).toBe(0);
		expect(parse_as_bytes('1')).toBe(1);
		expect(parse_as_bytes('0x200')).toBe(512);
		expect(parse_as_bytes('1e3')).toBe(1000);
	});

	it.each([
		['0xAB', 0xAB],
		['0x1b', 0x1B],
		['0xABKB', 0xAB * 1024],
		['0x1bM', 0x1B * 1024 ** 2],
		['0xABg', 0xAB * 1024 ** 3]
	])('parses hexadecimal byte counts ending in B or b: %s', (value, bytes) => {
		expect(parse_as_bytes(value)).toBe(bytes);
	});

	it('parses K suffix', () => {
		expect(parse_as_bytes('512K')).toBe(512 * 1024);
		expect(parse_as_bytes('1K')).toBe(1024);
	});

	it('parses KB suffix', () => {
		expect(parse_as_bytes('512KB')).toBe(512 * 1024);
	});

	it('parses M suffix', () => {
		expect(parse_as_bytes('10M')).toBe(10 * 1024 * 1024);
		expect(parse_as_bytes('10MB')).toBe(10 * 1024 * 1024);
	});

	it('parses G suffix', () => {
		expect(parse_as_bytes('1G')).toBe(1024 * 1024 * 1024);
		expect(parse_as_bytes('2GB')).toBe(2 * 1024 * 1024 * 1024);
	});

	it('handles whitespace', () => {
		expect(parse_as_bytes('  512K  ')).toBe(512 * 1024);
	});

	it('is case insensitive', () => {
		expect(parse_as_bytes('512k')).toBe(512 * 1024);
		expect(parse_as_bytes('10m')).toBe(10 * 1024 * 1024);
		expect(parse_as_bytes('1g')).toBe(1024 * 1024 * 1024);
		expect(parse_as_bytes('512kb')).toBe(512 * 1024);
	});

	it('returns NaN for non-numeric input', () => {
		expect(parse_as_bytes('abc')).toBeNaN();
	});

	it('returns NaN for empty, whitespace-only, and bare-suffix inputs', () => {
		for (const input of ['', '   ', '\t\n', 'B', 'b', 'K', 'k', 'M', 'm', 'G', 'g', 'KB', 'kb', 'MB', 'mb', 'GB', 'gb', '  B  ', '  KB  ']) {
			expect(parse_as_bytes(input), JSON.stringify(input)).toBeNaN();
		}
	});

	it('returns NaN for negative values (callers throw on NaN)', () => {
		expect(parse_as_bytes('-1')).toBeNaN();
		expect(parse_as_bytes('-100K')).toBeNaN();
		expect(parse_as_bytes('-1G')).toBeNaN();
	});

	it('returns NaN for Infinity and -Infinity', () => {
		expect(parse_as_bytes('Infinity')).toBeNaN();
		expect(parse_as_bytes('-Infinity')).toBeNaN();
	});
});

// - parse_origin -----------------------------------------------------------

describe('parse_origin', () => {
	it('returns undefined for undefined', () => {
		expect(parse_origin(undefined)).toBeUndefined();
	});

	it('parses valid http origin', () => {
		expect(parse_origin('http://localhost:3000')).toBe('http://localhost:3000');
	});

	it('parses valid https origin', () => {
		expect(parse_origin('https://example.com')).toBe('https://example.com');
	});

	it('strips path from origin', () => {
		expect(parse_origin('https://example.com/some/path')).toBe('https://example.com');
	});

	it('strips trailing whitespace', () => {
		expect(parse_origin('  https://example.com  ')).toBe('https://example.com');
	});

	it('throws for invalid URL', () => {
		expect(() => parse_origin('not-a-url')).toThrow('Invalid ORIGIN');
	});

	it('throws for non-http protocol', () => {
		expect(() => parse_origin('ftp://example.com')).toThrow('Only http:// and https://');
	});
});

// - Cookie parsing (imported from src/runtime/cookies.js) ------------------------

describe('parseCookies', () => {
	it('returns empty object for falsy input', () => {
		expect(parseCookies(undefined)).toEqual({});
		expect(parseCookies('')).toEqual({});
	});

	it('parses simple cookies', () => {
		expect(parseCookies('a=1; b=hello')).toEqual({ a: '1', b: 'hello' });
	});

	it('keeps the first value for each repeated name, including an empty value', () => {
		expect(parseCookies('a=1; a=2; blank=; blank=later')).toEqual({ a: '1', blank: '' });
	});

	it('handles URL-encoded values', () => {
		expect(parseCookies('name=hello%20world')).toEqual({ name: 'hello world' });
	});

	it('handles quoted values (RFC 6265)', () => {
		expect(parseCookies('session="abc123"')).toEqual({ session: 'abc123' });
	});

	it('handles values with = in them', () => {
		expect(parseCookies('data=a=b=c')).toEqual({ data: 'a=b=c' });
	});

	it('ignores pairs without =', () => {
		expect(parseCookies('noseparator')).toEqual({});
	});

	it('handles invalid percent-encoding gracefully', () => {
		expect(parseCookies('bad=%ZZ')).toEqual({ bad: '%ZZ' });
	});

	// Backed by Object.create(null): no Object.prototype chain, so a
	// hostile request with a `__proto__` cookie cannot stamp properties
	// on the prototype of the returned bag.
	it('returns a null-prototype object', () => {
		const cookies = parseCookies('a=1');
		expect(Object.getPrototypeOf(cookies)).toBe(null);
		// `toString`, `hasOwnProperty`, etc. are not inherited
		expect(/** @type {any} */ (cookies).toString).toBeUndefined();
		expect(/** @type {any} */ (cookies).hasOwnProperty).toBeUndefined();
	});

	it('does not pollute Object.prototype when given a `__proto__` cookie', () => {
		const cookies = parseCookies('__proto__=evil; sid=abc');
		expect(/** @type {any} */ ({}).polluted).toBeUndefined();
		// The cookie is still readable as an own property of the bag
		expect(cookies['__proto__']).toBe('evil');
		expect(cookies.sid).toBe('abc');
	});

	it('returns a null-proto bag even on empty input', () => {
		expect(Object.getPrototypeOf(parseCookies())).toBe(null);
		expect(Object.getPrototypeOf(parseCookies(''))).toBe(null);
	});

	it('trims only ASCII space and horizontal tab on names and values', () => {
		expect(parseCookies(' \t a \t = \t 1 \t ; \t b = 2 ')).toEqual({ a: '1', b: '2' });

		const nbsp = parseCookies('\u00a0__Host-sid=evil; __Host-sid=real');
		expect(nbsp['__Host-sid']).toBe('real');
		expect(nbsp['\u00a0__Host-sid']).toBe('evil');

		const enQuad = parseCookies('\u2000__Host-sid=evil; __Host-sid=real');
		expect(enQuad['__Host-sid']).toBe('real');
		expect(enQuad['\u2000__Host-sid']).toBe('evil');

		const trailingNbsp = parseCookies('__Host-sid\u00a0=evil; __Host-sid=real');
		expect(trailingNbsp['__Host-sid']).toBe('real');
		expect(trailingNbsp['__Host-sid\u00a0']).toBe('evil');

		for (const ws of ['\u000b', '\u000c', '\ufeff']) {
			const parsed = parseCookies(`${ws}__Host-sid=evil; __Host-sid=real`);
			expect(parsed['__Host-sid']).toBe('real');
			expect(parsed[`${ws}__Host-sid`]).toBe('evil');
		}

		const nonAsciiVal = parseCookies('sid=\u00a0val\u2000');
		expect(nonAsciiVal.sid).toBe('\u00a0val\u2000');
	});

	it('keeps lone U+00A0 and Unicode-space-padded names distinct from unpadded names', () => {
		const leading = parseCookies('\u00a0session=padded');
		expect(leading.session).toBeUndefined();
		expect(Object.hasOwn(leading, 'session')).toBe(false);
		expect(leading['\u00a0session']).toBe('padded');

		const trailing = parseCookies('session\u00a0=padded');
		expect(trailing.session).toBeUndefined();
		expect(Object.hasOwn(trailing, 'session')).toBe(false);
		expect(trailing['session\u00a0']).toBe('padded');

		const both = parseCookies('\u00a0session\u00a0=padded');
		expect(both.session).toBeUndefined();
		expect(both['\u00a0session\u00a0']).toBe('padded');

		const mixed = parseCookies(' \t \u00a0session \t = \t padded \t ');
		expect(mixed.session).toBeUndefined();
		expect(mixed['\u00a0session']).toBe('padded');

		const dupPadded = parseCookies('\u00a0session=first; \u00a0session=second');
		expect(dupPadded.session).toBeUndefined();
		expect(dupPadded['\u00a0session']).toBe('first');

		for (const ws of ['\u000b', '\u000c', '\u1680', '\u2000', '\u202f', '\u3000', '\ufeff']) {
			const lone = parseCookies(`${ws}session=padded`);
			expect(lone.session).toBeUndefined();
			expect(lone[`${ws}session`]).toBe('padded');
		}
	});
});

describe('joinCookieLines', () => {
	it.each([
		[['__Host-sid=evil; __Host-sid=real; a=1'], '__Host-sid=real; a=1'],
		[['__Host-sid \t ="evil";b=2; \t __Host-sid="real"'], 'b=2; \t __Host-sid="real"'],
		[['a=1', '__Host-sid=evil; b=2', 'c=3; __Host-sid=real'], 'a=1; b=2; c=3; __Host-sid=real'],
		// Both open a line, so either can be the look-alike.
		[['__Host-sid=evil', 'a=1', '__Host-sid=real'], 'a=1'],
		// The next name keeps its padding.
		[['__Host-a=1;\u00a0__Host-sid=evil; __Host-a=2'], '\u00a0__Host-sid=evil; __Host-a=2']
	])('drops an opening __Host- cookie whose name occurs again in %j', (lines, expected) => {
		expect(joinCookieLines(lines)).toBe(expected);
	});

	it.each([
		[['']],
		[['a=1; a=2; __Host-a=1; __Host-b=2']],
		[['__Host-a=1;  __Host-b=2 ;; __Host-ab=__Host-a']],
		[['__Host-sid; __Host-sid=real', '__Host-csrf=1']],
		[['a=1; __Host-sid=1; __Host-sid=2']],
		[['__Secure-sid=1; __Secure-sid=2', '__host-sid=1', '__host-sid=2']]
	])('only joins %j', (lines) => {
		expect(joinCookieLines(lines)).toBe(lines.join('; '));
	});
});

// - copyUpgradeUserData -----------------------------------------------------

describe('copyUpgradeUserData', () => {
	it('drops __proto__ and every native WebSocket method key without reading their values', () => {
		const source = { userId: 'u', nested: { unsubscribe: 0, ['__proto__']: 'nested-ok' } };
		const appSym = Symbol('app-meta');
		source[appSym] = 'kept';
		const read = [];
		for (const key of RESERVED_UPGRADE_DATA_KEYS) {
			Object.defineProperty(source, key, {
				enumerable: true,
				configurable: true,
				get() {
					read.push(key);
					throw new Error('reserved key read: ' + key);
				}
			});
		}

		const copied = copyUpgradeUserData(source);
		expect(read).toEqual([]);
		expect(copied.userId).toBe('u');
		expect(copied[appSym]).toBe('kept');
		expect(copied.nested).toEqual({ unsubscribe: 0, ['__proto__']: 'nested-ok' });
		for (const key of RESERVED_UPGRADE_DATA_KEYS) {
			expect(Object.hasOwn(copied, key), key).toBe(false);
		}
		expect(Array.isArray(RESERVED_UPGRADE_DATA_KEYS)).toBe(true);
		expect(Object.isFrozen(RESERVED_UPGRADE_DATA_KEYS)).toBe(true);
		expect(() => { /** @type {any} */ (RESERVED_UPGRADE_DATA_KEYS).push('extra'); }).toThrow(TypeError);
		expect(() => { /** @type {any} */ (RESERVED_UPGRADE_DATA_KEYS)[0] = 'changed'; }).toThrow(TypeError);
		for (const expected of [
			'__proto__', 'send', 'getBufferedAmount', 'end', 'close', 'ping',
			'subscribe', 'unsubscribe', 'isSubscribed', 'getTopics', 'publish',
			'cork', 'getRemoteAddress', 'getRemoteAddressAsText', 'getRemotePort',
			'getUserData', 'sendFirstFragment', 'sendFragment', 'sendLastFragment'
		]) {
			expect(RESERVED_UPGRADE_DATA_KEYS.includes(expected), expected).toBe(true);
		}
	});
});

// - MIME lookup ------------------------------------------------------------

describe('mimeLookup', () => {
	it('returns correct MIME types', () => {
		expect(mimeLookup('style.css')).toBe('text/css; charset=utf-8');
		expect(mimeLookup('app.js')).toBe('text/javascript; charset=utf-8');
		expect(mimeLookup('data.json')).toBe('application/json');
		expect(mimeLookup('page.html')).toBe('text/html; charset=utf-8');
		expect(mimeLookup('logo.png')).toBe('image/png');
	});

	it('handles nested paths', () => {
		expect(mimeLookup('assets/fonts/Inter.woff2')).toBe('font/woff2');
	});

	it('handles multiple dots', () => {
		expect(mimeLookup('bundle.min.js')).toBe('text/javascript; charset=utf-8');
	});

	it('returns octet-stream for unknown extensions', () => {
		expect(mimeLookup('file.xyz')).toBe('application/octet-stream');
	});

	it('returns octet-stream for no extension', () => {
		expect(mimeLookup('LICENSE')).toBe('application/octet-stream');
	});

	it('is case insensitive for extension', () => {
		expect(mimeLookup('image.PNG')).toBe('image/png');
		expect(mimeLookup('style.CSS')).toBe('text/css; charset=utf-8');
	});
});

// - decodePath (LRU decode cache) ------------------------------------------
// Inline copy of the internal handler.js function - same logic, fresh cache.

function makeDecodePath() {
	const DECODE_CACHE_MAX = 256;
	const cache = new Map();
	return function decodePath(pathname) {
		if (!pathname.includes('%')) return pathname;
		let result = cache.get(pathname);
		if (result !== undefined) return result;
		try {
			result = decodeURIComponent(pathname);
		} catch {
			result = null;
		}
		if (cache.size >= DECODE_CACHE_MAX) {
			cache.delete(cache.keys().next().value);
		}
		cache.set(pathname, result);
		return result;
	};
}

describe('decodePath', () => {
	it('returns pathname unchanged when no %', () => {
		const decodePath = makeDecodePath();
		expect(decodePath('/about')).toBe('/about');
		expect(decodePath('/')).toBe('/');
	});

	it('decodes valid percent-encoded sequences', () => {
		const decodePath = makeDecodePath();
		expect(decodePath('/hello%20world')).toBe('/hello world');
		expect(decodePath('/%C3%A9')).toBe('/é');
	});

	it('returns null for malformed percent-encoding', () => {
		const decodePath = makeDecodePath();
		expect(decodePath('/%ZZ')).toBeNull();
		expect(decodePath('/%')).toBeNull();
	});

	it('caches results (same object returned on repeated calls)', () => {
		const decodePath = makeDecodePath();
		const a = decodePath('/hello%20world');
		const b = decodePath('/hello%20world');
		expect(a).toBe(b); // same string reference from cache
	});

	it('caches null for invalid sequences', () => {
		const decodePath = makeDecodePath();
		const a = decodePath('/%ZZ');
		const b = decodePath('/%ZZ');
		expect(a).toBeNull();
		expect(b).toBeNull();
	});

	it('evicts oldest entry when cache is full', () => {
		const decodePath = makeDecodePath();
		// Fill the cache to DECODE_CACHE_MAX (256)
		for (let i = 0; i < 256; i++) {
			decodePath(`/path%20${i}`);
		}
		// Adding one more evicts the oldest (/path 0)
		decodePath('/path%20new');
		// The evicted entry is decoded again (cache miss -> same result)
		expect(decodePath('/path%200')).toBe('/path 0');
	});
});

// - esc and envelopePrefix --------------------------------------------------
// The production implementations: esc comes from the top-of-file utils import,
// envelopePrefix from the handler runtime (module-global cache - the eviction
// test below asserts recompute-on-miss, which holds regardless of prior cache
// contents).

describe('esc', () => {
	it.each([undefined, null, 123, true, 1n, Symbol('name'), [], {}, new String('name'), () => 'name'])('refuses non-string names without coercion: %s', value => {
		expect(() => esc(value)).toThrow(TypeError);
	});

	it('does not inspect a non-string name', () => {
		const value = new Proxy({}, { get() { throw new Error('unexpected property read'); } });
		expect(() => esc(value)).toThrow(TypeError);
	});

	it('wraps normal identifiers in quotes', () => {
		expect(esc('todos')).toBe('"todos"');
		expect(esc('created')).toBe('"created"');
	});

	it('allows hyphens, dots, and slashes', () => {
		expect(esc('my-topic')).toBe('"my-topic"');
		expect(esc('v1.chat')).toBe('"v1.chat"');
		expect(esc('room/42')).toBe('"room/42"');
	});

	it('throws for double-quote in name', () => {
		expect(() => esc('bad"name')).toThrow('invalid character');
	});

	it('throws for backslash in name', () => {
		expect(() => esc('bad\\name')).toThrow('invalid character');
	});

	it('throws for control characters', () => {
		expect(() => esc('bad\nname')).toThrow('invalid character');
		expect(() => esc('bad\x00name')).toThrow('invalid character');
	});
});

describe('envelopePrefix', () => {
	it.each(['topic', 'event'])('refuses a non-string %s before a colliding cache hit or coercion', field => {
		envelopePrefix('123', '123');
		for (const value of [123, ['123'], new String('123'), { toString() { return '123'; } }, new Proxy({}, { get() { throw new Error('unexpected coercion'); } })]) {
			expect(() => envelopePrefix(field === 'topic' ? value : '123', field === 'event' ? value : '123')).toThrow(TypeError);
		}
	});

	it('builds correct prefix string', () => {
		expect(envelopePrefix('chat', 'created'))
			.toBe('{"topic":"chat","event":"created","data":');
	});

	it('the prefix + JSON.stringify(data) + } forms valid JSON', () => {
		const prefix = envelopePrefix('todos', 'updated');
		const full = prefix + JSON.stringify({ id: 1, text: 'hello' }) + '}';
		expect(() => JSON.parse(full)).not.toThrow();
		const parsed = JSON.parse(full);
		expect(parsed.topic).toBe('todos');
		expect(parsed.event).toBe('updated');
		expect(parsed.data).toEqual({ id: 1, text: 'hello' });
	});

	it('returns the same string reference on cache hit', () => {
		const a = envelopePrefix('room', 'join');
		const b = envelopePrefix('room', 'join');
		expect(a).toBe(b);
	});

	it('treats topic+event as a combined key (no cross-collision)', () => {
		const a = envelopePrefix('foo', 'bar');
		const b = envelopePrefix('foob', 'ar');
		expect(a).not.toBe(b);
	});

	it('continues building valid prefixes when the cache is full', () => {
		for (let i = 0; i < ENVELOPE_CACHE_MAX; i++) {
			envelopePrefix(`topic${i}`, 'event');
		}
		// Misses still produce a prefix even before the next sweep.
		expect(envelopePrefix('topic_new', 'event')).toBe('{"topic":"topic_new","event":"event","data":');
		expect(envelopePrefix('topic0', 'event'))
			.toBe('{"topic":"topic0","event":"event","data":');
	});

	it('throws when topic contains invalid characters', () => {
		expect(() => envelopePrefix('bad"topic', 'event')).toThrow('invalid character');
	});
});

describe('completeEnvelope', () => {
	const prefix = '{"topic":"chat","event":"created","data":';

	it('no seq, no jitter = legacy {topic,event,data} shape verbatim', () => {
		expect(completeEnvelope(prefix, { id: 1 })).toBe(prefix + '{"id":1}}');
	});

	it('stamps seq when provided', () => {
		expect(completeEnvelope(prefix, { id: 1 }, 42)).toBe(prefix + '{"id":1},"seq":42}');
	});

	it('stamps the jitter window as j (no server-rolled offset - the raw window)', () => {
		expect(completeEnvelope(prefix, { id: 1 }, null, 5000)).toBe(prefix + '{"id":1},"j":5000}');
	});

	it('stamps both seq and j, in that order, as valid JSON', () => {
		const out = completeEnvelope(prefix, { id: 1 }, 42, 5000);
		expect(out).toBe(prefix + '{"id":1},"seq":42,"j":5000}');
		expect(() => JSON.parse(out)).not.toThrow();
		expect(JSON.parse(out).j).toBe(5000);
	});

	it('stops j at 60000 and takes only a positive number for a window', () => {
		for (const [stamp, args] of [['', [null]], [',"seq":9', [9]], [',"seq":9,"epoch":3', [9, 3]]]) {
			const tail = (jitter) => completeEnvelope(prefix, 1, args[0], jitter, args[1]).slice(prefix.length + 1);
			for (const none of [undefined, null, 0, -1, NaN, '5', false]) expect(tail(none), String(none)).toBe(stamp + '}');
			for (const [jitter, j] of [[0.5, 0.5], [60000, 60000], [60001, 60000], [Infinity, 60000]]) {
				expect(tail(jitter), String(jitter)).toBe(stamp + ',"j":' + j + '}');
			}
		}
	});

	it('omits j when null (seq present)', () => {
		expect(completeEnvelope(prefix, 1, 7, null)).toBe(prefix + '1,"seq":7}');
	});
});

// - get_origin (PORT_HEADER double-port fix) -------------------------------
// The runtime's get_origin is originFromHeaders over the env-derived header
// names, so the function under test here is the production one.

/** @param {Record<string, string>} headers @param {{ is_tls: boolean, protocol_header: string, host_header: string, port_header: string }} config */
function get_origin(headers, { is_tls, protocol_header, host_header, port_header }) {
	return originFromHeaders(headers, {
		isTls: is_tls,
		protocolHeader: protocol_header,
		hostHeader: host_header,
		portHeader: port_header
	});
}

describe('get_origin', () => {
	const defaults = { is_tls: false, protocol_header: '', host_header: '', port_header: '' };

	it('uses http by default', () => {
		expect(get_origin({ host: 'localhost:3000' }, defaults)).toBe('http://localhost:3000');
	});

	it('uses https for TLS', () => {
		expect(get_origin({ host: 'localhost:3000' }, { ...defaults, is_tls: true }))
			.toBe('https://localhost:3000');
	});

	it.each(['HTTPS', 'hTTpS', 'Http', 'HTTP'])('normalizes %s in the configured protocol header', scheme => {
		expect(get_origin(
			{ host: 'example.com', 'x-forwarded-proto': scheme },
			{ ...defaults, protocol_header: 'x-forwarded-proto' }
		)).toBe(scheme.toLowerCase() + '://example.com');
	});

	it('uses protocol header', () => {
		expect(get_origin(
			{ host: 'example.com', 'x-forwarded-proto': 'https' },
			{ ...defaults, protocol_header: 'x-forwarded-proto' }
		)).toBe('https://example.com');
	});

	it('uses host header', () => {
		expect(get_origin(
			{ host: 'internal:3000', 'x-forwarded-host': 'example.com' },
			{ ...defaults, host_header: 'x-forwarded-host' }
		)).toBe('http://example.com');
	});

	it('strips existing port when PORT_HEADER is used', () => {
		expect(get_origin(
			{ host: 'example.com:3000', 'x-forwarded-port': '8080' },
			{ ...defaults, port_header: 'x-forwarded-port' }
		)).toBe('http://example.com:8080');
	});

	it('does not double-port when host has port and PORT_HEADER is used', () => {
		const result = get_origin(
			{ host: 'example.com:3000', 'x-forwarded-port': '443' },
			{ ...defaults, port_header: 'x-forwarded-port' }
		);
		expect(result).toBe('http://example.com:443');
		expect(result).not.toContain(':3000');
	});

	it('preserves host port when no PORT_HEADER', () => {
		expect(get_origin(
			{ host: 'example.com:3000' },
			defaults
		)).toBe('http://example.com:3000');
	});

	it('throws when no host header', () => {
		expect(() => get_origin({}, defaults)).toThrow(OriginHeaderError);
		expect(() => get_origin({ host: '' }, defaults)).toThrow(OriginHeaderError);
	});

	it('refuses a host that would end the authority early', () => {
		// Each of these, concatenated with a target, moves the path, the query,
		// the fragment or the host itself: `http://a/other?` + `/` is `/other`.
		// One refused character per entry, so each is the only reason its entry
		// is refused.
		const BACKSLASH = String.fromCharCode(92);
		const TAB = String.fromCharCode(9);
		for (const host of ['a/other', 'a?', 'a#', 'a' + BACKSLASH + 'other', 'user@a', 'a b', 'a' + TAB + 'b', 'a"b', 'a<b', 'a|b', 'a^b', 'a`b', 'a{b', 'a:b', 'a:80:80', '[::1', '::1', '[::1]x', 'a]', 'a%2', 'a%zz', ':80', 'caf' + String.fromCharCode(0xe9) + '.test']) {
			let caught = null;
			try { get_origin({ host }, defaults); } catch (err) { caught = err; }
			expect(caught, JSON.stringify(host)).toBeInstanceOf(OriginHeaderError);
			expect(caught.header, JSON.stringify(host)).toBe('host');
			expect(caught.message, 'names the header, never the value').not.toContain(host);
		}
	});

	it('accepts every authority spelling RFC 3986 allows', () => {
		for (const host of ['example.com', 'EXAMPLE.com.', '127.0.0.1:3000', '[::1]', '[::1]:8080', '[::ffff:127.0.0.1]', 'a:', 'a%41', 'sub_domain.example', "a!$&'()*+,;=-._~b"]) {
			expect(get_origin({ host }, defaults), host).toBe('http://' + host);
		}
	});

	it('judges the host value the URL is built from', () => {
		const proxied = { ...defaults, host_header: 'x-forwarded-host' };
		expect(get_origin({ host: 'a/other?', 'x-forwarded-host': 'example.com' }, proxied), 'the Host header is not read').toBe('http://example.com');
		let caught = null;
		try { get_origin({ host: 'example.com', 'x-forwarded-host': 'a/other?' }, proxied); } catch (err) { caught = err; }
		expect(caught?.header).toBe('x-forwarded-host');
	});

	it('refuses a port header that is not a port number', () => {
		const ported = { ...defaults, port_header: 'x-forwarded-port' };
		for (const port of ['80/other', '0x50', '1e3', 'Infinity', '-1', ' 80', '80?', '65536', '00065536']) {
			let caught = null;
			try { get_origin({ host: 'example.com', 'x-forwarded-port': port }, ported); } catch (err) { caught = err; }
			expect(caught?.header, port).toBe('x-forwarded-port');
		}
		expect(get_origin({ host: 'example.com:', 'x-forwarded-port': '8443' }, ported), 'an empty host port goes too').toBe('http://example.com:8443');
		expect(get_origin({ host: '[::1]:3000', 'x-forwarded-port': '8443' }, ported)).toBe('http://[::1]:8443');
		expect(get_origin({ host: '[::1]', 'x-forwarded-port': '8443' }, ported)).toBe('http://[::1]:8443');
	});

	it('refuses a protocol header that is not http or https, a malformed escape included', () => {
		const proto = { ...defaults, protocol_header: 'x-forwarded-proto' };
		for (const value of ['ftp', 'https, https', 'HTTPs:', '%E0%A4%A', '%68ttps']) {
			let caught = null;
			try { get_origin({ host: 'example.com', 'x-forwarded-proto': value }, proto); } catch (err) { caught = err; }
			expect(caught?.header, value).toBe('x-forwarded-proto');
		}
		expect(get_origin({ host: 'example.com', 'x-forwarded-proto': 'https' }, proto)).toBe('https://example.com');
		expect(get_origin({ host: 'example.com' }, proto), 'absent falls back to the listener').toBe('http://example.com');
	});

	it('names the setting behind a refused header, and never blames a proxy for the Host header', () => {
		const source = { isTls: false, protocolHeader: 'x-forwarded-proto', hostHeader: 'x-forwarded-host', portHeader: 'x-forwarded-port' };
		expect(refusedHeaderSetting('x-forwarded-proto', source, '')).toBe('PROTOCOL_HEADER');
		expect(refusedHeaderSetting('x-forwarded-host', source, '')).toBe('HOST_HEADER');
		expect(refusedHeaderSetting('x-forwarded-port', source, '')).toBe('PORT_HEADER');
		expect(refusedHeaderSetting('x-forwarded-host', source, 'MYAPP_'), 'spelled as the operator sets it').toBe('MYAPP_HOST_HEADER');
		expect(refusedHeaderSetting('host', source, '')).toBe(null);
		// The README's nginx recipe sets HOST_HEADER=host; a refused Host is
		// still the client's.
		expect(refusedHeaderSetting('host', { ...source, hostHeader: 'host' }, '')).toBe(null);
		expect(refusedHeaderSetting('x-other', source, '')).toBe(null);
		// Every refusal originFromHeaders can throw maps back to its setting.
		for (const [headers, setting] of [
			[{ host: 'a', 'x-forwarded-proto': 'ftp' }, 'PROTOCOL_HEADER'],
			[{ host: 'a', 'x-forwarded-host': 'a/b' }, 'HOST_HEADER'],
			[{ host: 'a', 'x-forwarded-port': 'x' }, 'PORT_HEADER'],
			[{ host: 'a/b' }, null]
		]) {
			let caught = null;
			try { originFromHeaders(headers, source); } catch (err) { caught = err; }
			expect(refusedHeaderSetting(caught.header, source, ''), JSON.stringify(headers)).toBe(setting);
		}
	});

	it('builds an origin whose authority is exactly the host it was given', () => {
		// The property the checks exist for: whatever passes them, the URL parser
		// reads the whole value as the authority and nothing of it as a path.
		for (const host of ['example.com', 'a:', 'a%41', "a!$&'()*+,;=-._~b", '[::1]:8080']) {
			const url = new URL(get_origin({ host }, defaults) + '/routed?q=1');
			expect(url.pathname, host).toBe('/routed');
			expect(url.search, host).toBe('?q=1');
			expect(url.username + url.password, host).toBe('');
		}
	});
});

// - Sensitive userData key detection ----------------------------------------
// Inline copy of the detection predicate from the upgrade handler.

const SENSITIVE_KEY_PATTERNS = ['token', 'secret', 'password', 'key', 'session', 'credential'];

function isSensitiveKey(name) {
	const lower = name.toLowerCase();
	return SENSITIVE_KEY_PATTERNS.some((s) => lower.includes(s));
}

describe('sensitive userData key detection', () => {
	it('flags exact pattern matches', () => {
		expect(isSensitiveKey('token')).toBe(true);
		expect(isSensitiveKey('secret')).toBe(true);
		expect(isSensitiveKey('password')).toBe(true);
		expect(isSensitiveKey('key')).toBe(true);
		expect(isSensitiveKey('session')).toBe(true);
		expect(isSensitiveKey('credential')).toBe(true);
	});

	it('flags keys containing a pattern as a substring', () => {
		expect(isSensitiveKey('accessToken')).toBe(true);
		expect(isSensitiveKey('apiKey')).toBe(true);
		expect(isSensitiveKey('sessionId')).toBe(true);
		expect(isSensitiveKey('userPassword')).toBe(true);
		expect(isSensitiveKey('secretKey')).toBe(true);
	});

	it('is case-insensitive', () => {
		expect(isSensitiveKey('TOKEN')).toBe(true);
		expect(isSensitiveKey('AccessToken')).toBe(true);
		expect(isSensitiveKey('SESSION_ID')).toBe(true);
	});

	it('does not flag benign keys', () => {
		expect(isSensitiveKey('userId')).toBe(false);
		expect(isSensitiveKey('role')).toBe(false);
		expect(isSensitiveKey('name')).toBe(false);
		expect(isSensitiveKey('plan')).toBe(false);
		expect(isSensitiveKey('locale')).toBe(false);
	});
});

// - Cache trim algorithm -----------------------------------------------------
// Inline copy of the "delete oldest half when at capacity" logic.

function trimCache(cache, max) {
	if (cache.size >= max) {
		let i = 0;
		for (const k of cache.keys()) {
			if (i++ >= max / 2) break;
			cache.delete(k);
		}
	}
}

describe('cache trim (oldest-half eviction)', () => {
	it('does not trim when below capacity', () => {
		const m = new Map([['a', 1], ['b', 2]]);
		trimCache(m, 10);
		expect(m.size).toBe(2);
	});

	it('removes the oldest half when at capacity', () => {
		const m = new Map();
		for (let i = 0; i < 8; i++) m.set(`k${i}`, i);
		trimCache(m, 8);
		expect(m.size).toBe(4);
		// Newest half survives
		expect(m.has('k4')).toBe(true);
		expect(m.has('k7')).toBe(true);
		// Oldest half evicted
		expect(m.has('k0')).toBe(false);
		expect(m.has('k3')).toBe(false);
	});

	it('is a no-op when cache size is exactly half of max', () => {
		const m = new Map([['a', 1], ['b', 2]]);
		trimCache(m, 4);
		expect(m.size).toBe(2);
	});
});

// - Worker heartbeat timeout decision ----------------------------------------
// Inline copy of the predicate used in the primary thread's heartbeat interval.

function isWorkerUnresponsive(lastHeartbeat, now, timeoutMs) {
	return lastHeartbeat > 0 && now - lastHeartbeat > timeoutMs;
}

describe('worker heartbeat timeout', () => {
	const TIMEOUT = 30000;

	it('not unresponsive when lastHeartbeat is 0 (still starting)', () => {
		expect(isWorkerUnresponsive(0, Date.now(), TIMEOUT)).toBe(false);
	});

	it('not unresponsive when last ack is within timeout window', () => {
		const now = Date.now();
		expect(isWorkerUnresponsive(now - 5000, now, TIMEOUT)).toBe(false);
	});

	it('not unresponsive exactly at timeout boundary', () => {
		const now = Date.now();
		expect(isWorkerUnresponsive(now - TIMEOUT, now, TIMEOUT)).toBe(false);
	});

	it('unresponsive when last ack is beyond timeout', () => {
		const now = Date.now();
		expect(isWorkerUnresponsive(now - TIMEOUT - 1, now, TIMEOUT)).toBe(true);
	});

	it('unresponsive when worker has been silent for much longer', () => {
		const now = Date.now();
		expect(isWorkerUnresponsive(now - 60000, now, TIMEOUT)).toBe(true);
	});
});

// - Sliding window rate estimate ---------------------------------------------
// Inline copy of the estimate formula used in the upgrade rate limiter.

function slidingEstimate(entry, now, windowMs) {
	const elapsed = now - entry.windowStart;
	return entry.prev * (1 - elapsed / windowMs) + entry.curr;
}

describe('sliding window rate estimate', () => {
	const WINDOW = 10000; // 10s window for easy arithmetic

	it('at window start, estimate equals curr only (prev=0)', () => {
		const now = 1000000;
		const entry = { prev: 0, curr: 3, windowStart: now };
		expect(slidingEstimate(entry, now, WINDOW)).toBe(3);
	});

	it('prev contributes fully at the start of a new window', () => {
		// Just rotated: prev=5, curr=0, elapsed=0
		const now = 1000000;
		const entry = { prev: 5, curr: 0, windowStart: now };
		expect(slidingEstimate(entry, now, WINDOW)).toBe(5);
	});

	it('prev fades to half at 50% through the window', () => {
		const start = 1000000;
		const now = start + WINDOW / 2;
		const entry = { prev: 10, curr: 2, windowStart: start };
		// 10 * 0.5 + 2 = 7
		expect(slidingEstimate(entry, now, WINDOW)).toBe(7);
	});

	it('prev fades to zero at the end of the window', () => {
		const start = 1000000;
		const now = start + WINDOW;
		const entry = { prev: 10, curr: 4, windowStart: start };
		// 10 * 0 + 4 = 4
		expect(slidingEstimate(entry, now, WINDOW)).toBe(4);
	});

	it('boundary burst: end of window N + start of window N+1 is rate-limited', () => {
		// Fixed window would allow LIMIT requests at the end of window N
		// and another LIMIT at the start of window N+1.
		// Sliding window prevents this.
		const LIMIT = 5;
		const start = 1000000;
		// Fill current window to the limit right before rotation
		const entry = { prev: 0, curr: LIMIT, windowStart: start };
		// Rotate (elapsed >= WINDOW)
		const now = start + WINDOW;
		entry.prev = entry.curr;
		entry.curr = 0;
		entry.windowStart = now;
		// Immediately after rotation, elapsed=0, estimate = prev * 1 + curr = LIMIT
		const estimate = slidingEstimate(entry, now, WINDOW);
		expect(estimate).toBe(LIMIT); // not zero  - previous window still counts
		expect(estimate >= LIMIT).toBe(true); // would be rejected
	});
});

// - Proportional jitter backoff ----------------------------------------------
// Inline copy of the delay formula from scheduleReconnect().

function getReconnectDelay(attempt, base, max) {
	const b = Math.min(base * Math.pow(1.5, attempt), max);
	const jitter = b * 0.25 * (Math.random() * 2 - 1);
	return Math.max(0, b + jitter);
}

describe('proportional jitter backoff', () => {
	it('delay is always non-negative', () => {
		for (let attempt = 0; attempt < 20; attempt++) {
			const d = getReconnectDelay(attempt, 3000, 30000);
			expect(d).toBeGreaterThanOrEqual(0);
		}
	});

	it('delay stays within ±25% of the base, capped at max', () => {
		const BASE = 3000;
		const MAX = 30000;
		for (let attempt = 0; attempt < 20; attempt++) {
			const base = Math.min(BASE * Math.pow(1.5, attempt), MAX);
			const d = getReconnectDelay(attempt, BASE, MAX);
			expect(d).toBeGreaterThanOrEqual(0);
			// Upper bound: base + 25% jitter (base is capped at MAX already)
			expect(d).toBeLessThanOrEqual(base * 1.25 + 1); // +1 for float rounding
		}
	});

	it('jitter is proportional: spread grows with base delay', () => {
		// Sample many values at attempt=0 (base=3s) vs attempt=10 (base=30s)
		// and verify spread is proportional.
		const samples0 = Array.from({ length: 500 }, () => getReconnectDelay(0, 3000, 30000));
		const samples10 = Array.from({ length: 500 }, () => getReconnectDelay(10, 3000, 30000));
		const range0 = Math.max(...samples0) - Math.min(...samples0);
		const range10 = Math.max(...samples10) - Math.min(...samples10);
		// At attempt=0 base=3000, range ~= 1500 (±25% of 3000)
		// At attempt=10 base=30000, range ~= 15000 (±25% of 30000)
		// So range10 should be significantly larger than range0
		expect(range10).toBeGreaterThan(range0 * 3);
	});
});

// - Close code classification ------------------------------------------------

describe('classifyCloseCode', () => {
	/** @type {(code: number | undefined) => 'TERMINAL' | 'THROTTLE' | 'RETRY'} */
	let classifyCloseCode;

	beforeAll(async () => {
		({ classifyCloseCode } = await import('../src/client.js'));
	});

	it('classifies 1008 (policy violation) as TERMINAL', () => {
		expect(classifyCloseCode(1008)).toBe('TERMINAL');
	});

	it('classifies 4401 (unauthorized) as TERMINAL', () => {
		expect(classifyCloseCode(4401)).toBe('TERMINAL');
	});

	it('classifies 4403 (forbidden) as TERMINAL', () => {
		expect(classifyCloseCode(4403)).toBe('TERMINAL');
	});

	it('classifies 4429 (rate limited) as THROTTLE', () => {
		expect(classifyCloseCode(4429)).toBe('THROTTLE');
	});

	it('classifies normal close codes as RETRY', () => {
		for (const code of [1000, 1001, 1006, 1011, 1012]) {
			expect(classifyCloseCode(code)).toBe('RETRY');
		}
	});

	it('classifies undefined as RETRY (best-effort retry on weird disconnect)', () => {
		expect(classifyCloseCode(undefined)).toBe('RETRY');
	});

	it('classifies arbitrary unknown codes as RETRY', () => {
		for (const code of [1002, 3000, 4000, 4500, 5000]) {
			expect(classifyCloseCode(code)).toBe('RETRY');
		}
	});
});

// - Zombie connection detection ----------------------------------------------
// Inline copy of the predicate used in the activity timer in client.js.

function isZombieConnection(lastServerMessage, now, timeoutMs) {
	return now - lastServerMessage > timeoutMs;
}

describe('zombie connection detection', () => {
	const TIMEOUT = 150000;

	it('not a zombie when a message was just received', () => {
		const now = Date.now();
		expect(isZombieConnection(now, now, TIMEOUT)).toBe(false);
	});

	it('not a zombie within the timeout window', () => {
		const now = Date.now();
		expect(isZombieConnection(now - 60000, now, TIMEOUT)).toBe(false);
	});

	it('not a zombie exactly at the timeout boundary', () => {
		const now = Date.now();
		expect(isZombieConnection(now - TIMEOUT, now, TIMEOUT)).toBe(false);
	});

	it('zombie when server has been silent beyond the timeout', () => {
		const now = Date.now();
		expect(isZombieConnection(now - TIMEOUT - 1, now, TIMEOUT)).toBe(true);
	});

	it('zombie when connection has been dead for a long time', () => {
		const now = Date.now();
		expect(isZombieConnection(now - 300000, now, TIMEOUT)).toBe(true);
	});
});

// - Content-Disposition for download-type static files ----------------------
// Inline copy of the extension check and header-value builder in cacheDir().

const DOWNLOAD_EXTENSIONS = new Set([
	'.zip', '.tar', '.tgz', '.bz2', '.xz', '.7z', '.rar',
	'.exe', '.msi', '.dmg', '.pkg', '.deb', '.rpm', '.apk', '.ipa',
	'.iso', '.img', '.bin'
]);

// The extension gate stays local (it mirrors the handler's own branch), but the
// VALUE now comes from the shipped builder rather than a second copy of it.
// While the sanitisation was re-implemented here, every case below passed
// against the test's own version and the production line was pinned by nothing:
// production stripped only the quote and backslash, and no case here could have
// noticed.
function getContentDisposition(relPath) {
	const lastDot = relPath.lastIndexOf('.');
	const ext = lastDot >= 0 ? relPath.slice(lastDot).toLowerCase() : '';
	if (!DOWNLOAD_EXTENSIONS.has(ext)) return null;
	const slash = relPath.lastIndexOf('/');
	const basename = slash >= 0 ? relPath.slice(slash + 1) : relPath;
	return contentDispositionValue(basename);
}

describe('content-disposition for download files', () => {
	it('archive extensions get attachment header', () => {
		for (const ext of ['.zip', '.tar', '.tgz', '.bz2', '.xz', '.7z', '.rar']) {
			expect(getContentDisposition(`files/archive${ext}`)).toBe(`attachment; filename="archive${ext}"`);
		}
	});

	it('installer extensions get attachment header', () => {
		for (const ext of ['.exe', '.msi', '.dmg', '.pkg', '.deb', '.rpm', '.apk', '.ipa']) {
			expect(getContentDisposition(`dist/setup${ext}`)).toBe(`attachment; filename="setup${ext}"`);
		}
	});

	it('image/disk extensions get attachment header', () => {
		expect(getContentDisposition('releases/os.iso')).toBe('attachment; filename="os.iso"');
		expect(getContentDisposition('releases/disk.img')).toBe('attachment; filename="disk.img"');
		expect(getContentDisposition('releases/fw.bin')).toBe('attachment; filename="fw.bin"');
	});

	it('web asset extensions do not get attachment header', () => {
		for (const name of ['app.js', 'style.css', 'index.html', 'logo.png', 'font.woff2', 'data.json']) {
			expect(getContentDisposition(name)).toBeNull();
		}
	});

	it('extension check is case-insensitive', () => {
		expect(getContentDisposition('backup.ZIP')).toBe('attachment; filename="backup.ZIP"');
		expect(getContentDisposition('setup.EXE')).toBe('attachment; filename="setup.EXE"');
	});

	it('unsafe filename characters are stripped', () => {
		expect(getContentDisposition('dist/bad"name.zip')).toBe('attachment; filename="badname.zip"');
		expect(getContentDisposition('dist/back\\slash.zip')).toBe('attachment; filename="backslash.zip"');
	});

	it('filename from nested path uses only the basename', () => {
		expect(getContentDisposition('releases/v1.0/package.tar')).toBe('attachment; filename="package.tar"');
	});
});

// - parseRange behavior -------------------------------------------------------
// The shipped parser (src/runtime/utils/byte-range.js), the one serveStatic
// calls. An earlier version of this block held an inline copy, so every case
// passed against its own transcription while the served line went unpinned.

describe('parseRange', () => {
	it('parses a simple byte range', () => {
		expect(parseRange('bytes=0-499', 1000)).toEqual({ start: 0, end: 499 });
	});

	it('matches the byte unit without regard to case', () => {
		expect(parseRange('ByTeS=2-5', 10)).toEqual({ start: 2, end: 5 });
		expect(parseRange('BYTES=-1', 10)).toEqual({ start: 9, end: 9 });
		expect(parseRange('Bytes=-0', 10)).toBeNull();
		expect(parseRange('Bytes=2-1', 10)).toBe(false);
		expect(parseRange('KBytes=0-1', 10)).toBe(false);
	});

	it('clamps a decimal end or suffix beyond the finite number range', () => {
		const huge = '9'.repeat(310);
		expect(parseRange('bytes=3-' + huge, 10)).toEqual({ start: 3, end: 9 });
		expect(parseRange('bytes=-' + huge, 10)).toEqual({ start: 0, end: 9 });
		expect(parseRange('bytes=3-' + huge + 'x', 10)).toBe(false);
	});

	it('distinguishes reversed ranges from starts beyond EOF even when offsets round together', () => {
		const huge = '9'.repeat(310);
		expect(parseRange('bytes=' + huge + '-', 10)).toBeNull();
		expect(parseRange('bytes=' + huge + '-0' + huge, 10)).toBeNull();
		expect(parseRange('bytes=' + huge + '0-' + huge, 10)).toBe(false);
		expect(parseRange('bytes=9007199254740993-09007199254740992', 10)).toBe(false);
		expect(parseRange('bytes=09007199254740992-9007199254740993', 10)).toBeNull();
	});

	it('a zero-length suffix (bytes=-0) is unsatisfiable, not ignorable', () => {
		// RFC 9110 14.2: a suffix range is satisfiable only with a NON-ZERO
		// length. null is the 416 outcome; false would have served the whole
		// body for a request that asked for none of it.
		expect(parseRange('bytes=-0', 1000)).toBeNull();
		expect(parseRange('bytes=-00', 1000)).toBeNull();
		expect(parseRange('bytes=-1', 1000)).toEqual({ start: 999, end: 999 });
	});

	it('a suffix longer than the representation is the whole representation', () => {
		expect(parseRange('bytes=-5000', 1000)).toEqual({ start: 0, end: 999 });
	});

	it('a bare dash is malformed, not a zero suffix', () => {
		expect(parseRange('bytes=-', 1000)).toBe(false);
	});

	it('parses an open-ended range (bytes=N-)', () => {
		expect(parseRange('bytes=500-', 1000)).toEqual({ start: 500, end: 999 });
	});

	it('parses a suffix range (bytes=-N)', () => {
		expect(parseRange('bytes=-200', 1000)).toEqual({ start: 800, end: 999 });
	});

	it('returns false for multi-range (comma-separated)', () => {
		expect(parseRange('bytes=0-499,600-699', 1000)).toBe(false);
	});

	it('returns null for unsatisfiable range (start >= fileSize)', () => {
		expect(parseRange('bytes=1000-1099', 1000)).toBeNull();
	});

	it('returns false for bad prefix', () => {
		expect(parseRange('units=0-499', 1000)).toBe(false);
	});

	it('clamps end to fileSize - 1', () => {
		expect(parseRange('bytes=0-9999', 100)).toEqual({ start: 0, end: 99 });
	});

	it('returns false for malformed end token (bytes=0-1oops)', () => {
		expect(parseRange('bytes=0-1oops', 1000)).toBe(false);
	});

	it('returns false for malformed start token (bytes=1oops-100)', () => {
		expect(parseRange('bytes=1oops-100', 1000)).toBe(false);
	});

	it('returns false for malformed suffix token (bytes=-1oops)', () => {
		expect(parseRange('bytes=-1oops', 1000)).toBe(false);
	});

	it('accepts leading zeros (bytes=007-100 is valid per RFC grammar)', () => {
		expect(parseRange('bytes=007-100', 1000)).toEqual({ start: 7, end: 100 });
	});

	it('null and false have distinct semantics (null = 416, false = 200 fallback)', () => {
		// null: syntactically valid, start >= fileSize -> 416
		expect(parseRange('bytes=1000-1099', 1000)).toBeNull();
		// false: syntactically invalid -> 200 fallback
		expect(parseRange('bytes=0-1oops', 1000)).toBe(false);
		// both are falsy but only null should trigger 416
		expect(parseRange('bytes=1000-1099', 1000) === null).toBe(true);
		expect(parseRange('bytes=0-1oops', 1000) === false).toBe(true);
	});
});

// - serveStatic multi-range fallback decision ---------------------------------
// Inline copy of the comma-check that gates parseRange in serveStatic.

function shouldServeFullForRange(rangeHeader) {
	return rangeHeader.includes(',');
}

describe('serveStatic multi-range fallback', () => {
	it('single range does not trigger full-content fallback', () => {
		expect(shouldServeFullForRange('bytes=0-499')).toBe(false);
	});

	it('multi-range triggers full-content fallback', () => {
		expect(shouldServeFullForRange('bytes=0-499,600-699')).toBe(true);
	});

	it('open-ended range does not trigger fallback', () => {
		expect(shouldServeFullForRange('bytes=500-')).toBe(false);
	});
});

// - platform.publish() clustered return value ---------------------------------
// Inline copy of the return-value logic.

function publishResult(localResult, relayed) {
	return localResult || relayed;
}

describe('platform.publish clustered return value', () => {
	it('returns true when local app had subscribers', () => {
		expect(publishResult(true, false)).toBe(true);
	});

	it('returns true when relayed to other workers (even if local had none)', () => {
		expect(publishResult(false, true)).toBe(true);
	});

	it('returns true when both local and relayed delivered', () => {
		expect(publishResult(true, true)).toBe(true);
	});

	it('returns false only when no local subscribers and no relay', () => {
		expect(publishResult(false, false)).toBe(false);
	});
});

// - resolveClientIp ----------------------------------------------------------
// Inline copy of the helper added to handler.js.

function makeResolveClientIp(address_header, xff_depth) {
	return function resolveClientIp(rawIp, headers) {
		if (!address_header) return rawIp;
		const value = headers[address_header];
		if (!value) return rawIp;
		if (address_header === 'x-forwarded-for') {
			if (value.length > 8192) return rawIp;
			const addresses = value.split(',');
			if (xff_depth > addresses.length) return rawIp;
			return addresses[addresses.length - xff_depth].trim();
		}
		return value;
	};
}

describe('resolveClientIp', () => {
	it('returns raw IP when no address_header configured', () => {
		const resolve = makeResolveClientIp('', 1);
		expect(resolve('1.2.3.4', {})).toBe('1.2.3.4');
	});

	it('returns raw IP when configured header is absent from request', () => {
		const resolve = makeResolveClientIp('x-real-ip', 1);
		expect(resolve('1.2.3.4', {})).toBe('1.2.3.4');
	});

	it('returns the configured header value for non-XFF headers', () => {
		const resolve = makeResolveClientIp('x-real-ip', 1);
		expect(resolve('10.0.0.1', { 'x-real-ip': '203.0.113.5' })).toBe('203.0.113.5');
	});

	it('returns the rightmost-N XFF address per xff_depth=1', () => {
		const resolve = makeResolveClientIp('x-forwarded-for', 1);
		expect(resolve('10.0.0.1', { 'x-forwarded-for': '1.1.1.1, 2.2.2.2, 3.3.3.3' })).toBe('3.3.3.3');
	});

	it('returns the correct address for xff_depth=2', () => {
		const resolve = makeResolveClientIp('x-forwarded-for', 2);
		expect(resolve('10.0.0.1', { 'x-forwarded-for': '1.1.1.1, 2.2.2.2, 3.3.3.3' })).toBe('2.2.2.2');
	});

	it('falls back to raw IP when XFF has fewer addresses than xff_depth', () => {
		const resolve = makeResolveClientIp('x-forwarded-for', 5);
		expect(resolve('10.0.0.1', { 'x-forwarded-for': '1.1.1.1' })).toBe('10.0.0.1');
	});

	it('falls back to raw IP when XFF header is absurdly long', () => {
		const resolve = makeResolveClientIp('x-forwarded-for', 1);
		const longValue = '1.2.3.4, '.repeat(1000);
		expect(resolve('10.0.0.1', { 'x-forwarded-for': longValue })).toBe('10.0.0.1');
	});

	it('trims whitespace from XFF result', () => {
		const resolve = makeResolveClientIp('x-forwarded-for', 1);
		expect(resolve('10.0.0.1', { 'x-forwarded-for': '1.1.1.1,  203.0.113.5  ' })).toBe('203.0.113.5');
	});
});

// - serializeCookie --------------------------------------------------------

describe('serializeCookie', () => {
	it('serializes a minimal cookie', () => {
		expect(serializeCookie('session', 'abc')).toBe('session=abc');
	});

	it('URL-encodes the value by default', () => {
		expect(serializeCookie('name', 'a b&c')).toBe('name=a%20b%26c');
	});

	it('skips URL-encoding when encode:false', () => {
		expect(serializeCookie('name', 'raw.base64+stuff/==', { encode: false })).toBe('name=raw.base64+stuff/==');
	});

	it('adds Path, Domain, and Max-Age', () => {
		expect(serializeCookie('s', 'x', { path: '/', domain: 'example.com', maxAge: 60 }))
			.toBe('s=x; Domain=example.com; Path=/; Max-Age=60');
	});

	it('adds Expires as UTC string', () => {
		const expires = new Date('2026-04-16T12:00:00Z');
		const out = serializeCookie('s', 'x', { expires });
		expect(out).toBe('s=x; Expires=' + expires.toUTCString());
	});

	it('adds HttpOnly, Secure, and Partitioned', () => {
		expect(serializeCookie('s', 'x', { httpOnly: true, secure: true, partitioned: true }))
			.toBe('s=x; HttpOnly; Secure; Partitioned');
	});

	it('normalizes SameSite to Pascal case', () => {
		expect(serializeCookie('s', 'x', { sameSite: 'lax' })).toBe('s=x; SameSite=Lax');
		expect(serializeCookie('s', 'x', { sameSite: 'Strict' })).toBe('s=x; SameSite=Strict');
		expect(serializeCookie('s', 'x', { sameSite: 'none' })).toBe('s=x; SameSite=None');
	});

	it('maps SameSite boolean to string', () => {
		expect(serializeCookie('s', 'x', { sameSite: true })).toBe('s=x; SameSite=Strict');
		expect(serializeCookie('s', 'x', { sameSite: false })).toBe('s=x');
	});

	it('rejects invalid SameSite values', () => {
		// @ts-expect-error intentional invalid input
		expect(() => serializeCookie('s', 'x', { sameSite: 'banana' })).toThrow('SameSite');
	});

	it('rejects invalid cookie names', () => {
		expect(() => serializeCookie('', 'x')).toThrow('Invalid cookie name');
		expect(() => serializeCookie('a b', 'x')).toThrow('Invalid cookie name');
		expect(() => serializeCookie('a;b', 'x')).toThrow('Invalid cookie name');
		expect(() => serializeCookie('a=b', 'x')).toThrow('Invalid cookie name');
	});

	it('rejects invalid values when encode:false', () => {
		expect(() => serializeCookie('s', 'a b', { encode: false })).toThrow('Invalid cookie value');
		expect(() => serializeCookie('s', 'a;b', { encode: false })).toThrow('Invalid cookie value');
	});

	it('rejects non-finite Max-Age', () => {
		expect(() => serializeCookie('s', 'x', { maxAge: Infinity })).toThrow('Max-Age');
		expect(() => serializeCookie('s', 'x', { maxAge: NaN })).toThrow('Max-Age');
	});

	it('floors fractional Max-Age', () => {
		expect(serializeCookie('s', 'x', { maxAge: 60.9 })).toBe('s=x; Max-Age=60');
	});

	it('supports the full session-cookie pattern', () => {
		const out = serializeCookie('session', 'abc.def', {
			path: '/',
			httpOnly: true,
			secure: true,
			sameSite: 'lax',
			maxAge: 60 * 60 * 24 * 7
		});
		expect(out).toBe('session=abc.def; Path=/; Max-Age=604800; HttpOnly; Secure; SameSite=Lax');
	});

	// Pre-fix, path/domain were concatenated verbatim. An attacker-
	// influenced string with CRLF, `;`, or whitespace could splice an
	// HTTP-response-splitting sequence or strip security attributes.
	describe('rejects path/domain with structurally hostile chars', () => {
		it('throws when path contains CR/LF', () => {
			expect(() => serializeCookie('s', 'v', { path: '/foo\r\nX-Evil: pwned' }))
				.toThrow(/Invalid Path/);
		});
		it('throws when domain contains CR/LF', () => {
			expect(() => serializeCookie('s', 'v', { domain: 'evil.com\r\nSet-Cookie: stolen=1' }))
				.toThrow(/Invalid Domain/);
		});
		it('throws when path contains a smuggled attribute', () => {
			expect(() => serializeCookie('s', 'v', { path: '/a; HttpOnly; Domain=victim.com' }))
				.toThrow(/Invalid Path/);
		});
		it('throws when domain contains a smuggled attribute', () => {
			expect(() => serializeCookie('s', 'v', { domain: 'a.com; HttpOnly' }))
				.toThrow(/Invalid Domain/);
		});
		it('throws on bare CR or LF in path', () => {
			expect(() => serializeCookie('s', 'v', { path: '/foo\rbar' })).toThrow(/Invalid Path/);
			expect(() => serializeCookie('s', 'v', { path: '/foo\nbar' })).toThrow(/Invalid Path/);
		});
		it('throws on whitespace in domain', () => {
			expect(() => serializeCookie('s', 'v', { domain: 'a.com b.com' })).toThrow(/Invalid Domain/);
		});
		it('throws on a `,` in path (Set-Cookie split vector)', () => {
			expect(() => serializeCookie('s', 'v', { path: '/a,/b' })).toThrow(/Invalid Path/);
		});
		it('throws on non-string path/domain', () => {
			expect(() => serializeCookie('s', 'v', { path: /** @type {any} */ (42) })).toThrow(/Invalid Path/);
			expect(() => serializeCookie('s', 'v', { domain: /** @type {any} */ (true) })).toThrow(/Invalid Domain/);
		});
		it('still accepts legitimate paths with `/`, `.`, `-`, alphanumeric', () => {
			expect(serializeCookie('s', 'v', { path: '/api/v1' })).toContain('Path=/api/v1');
			expect(serializeCookie('s', 'v', { path: '/users/123' })).toContain('Path=/users/123');
		});
		it('still accepts legitimate domains', () => {
			expect(serializeCookie('s', 'v', { domain: 'example.com' })).toContain('Domain=example.com');
			expect(serializeCookie('s', 'v', { domain: '.app.example.com' })).toContain('Domain=.app.example.com');
		});
	});
});

// - createCookies ----------------------------------------------------------

describe('createCookies', () => {
	// Plain HTTP on localhost: the one shape where the Secure default is
	// intentionally omitted, so exact-string assertions stay stable.
	const LOCAL_URL = 'http://localhost:5173/__ws/auth';

	it('reads cookies from the request Cookie header', () => {
		const c = createCookies('session=abc; theme=dark', LOCAL_URL);
		expect(c.get('session')).toBe('abc');
		expect(c.get('theme')).toBe('dark');
		expect(c.get('missing')).toBeUndefined();
	});

	it('returns all cookies via getAll()', () => {
		const c = createCookies('a=1; b=2', LOCAL_URL);
		expect(c.getAll()).toEqual({ a: '1', b: '2' });
	});

	it('set() accumulates outgoing Set-Cookie strings', () => {
		const c = createCookies(undefined, LOCAL_URL);
		c.set('a', '1', { path: '/' });
		c.set('b', '2', { path: '/' });
		expect(c._serialize()).toEqual([
			'a=1; Path=/; HttpOnly; SameSite=Lax',
			'b=2; Path=/; HttpOnly; SameSite=Lax'
		]);
	});

	it('set() makes subsequent get() return the new value', () => {
		const c = createCookies('a=old', LOCAL_URL);
		c.set('a', 'new', { path: '/' });
		expect(c.get('a')).toBe('new');
	});

	it('matches SvelteKit protective defaults using the request URL', () => {
		const c = createCookies(undefined, 'https://example.com/__ws/auth');
		c.set('session', 'abc', { path: '/' });
		expect(c._serialize()).toEqual([
			'session=abc; Path=/; HttpOnly; Secure; SameSite=Lax'
		]);
	});

	it('omits Secure only for plain HTTP on localhost', () => {
		const local = createCookies(undefined, 'http://localhost:5173/__ws/auth');
		local.set('session', 'abc', { path: '/' });
		expect(local._serialize()[0]).not.toContain('; Secure');

		const localTls = createCookies(undefined, 'https://localhost/__ws/auth');
		localTls.set('session', 'abc', { path: '/' });
		expect(localTls._serialize()[0]).toContain('; Secure');

		const nonLocalHttp = createCookies(undefined, 'http://dev.example.com/__ws/auth');
		nonLocalHttp.set('session', 'abc', { path: '/' });
		expect(nonLocalHttp._serialize()[0]).toContain('; Secure');
	});

	it('refuses to run without the request URL', () => {
		// The URL drives the Secure default and relative-path resolution; a
		// fallback default here is a fail-open shape (session cookies without
		// Secure for every caller that forgets the argument).
		expect(() => createCookies('a=1')).toThrow('requires the request URL');
		expect(() => createCookies('a=1', '')).toThrow('requires the request URL');
	});

	it('resolves a relative path against the request URL like SvelteKit', () => {
		const c = createCookies(undefined, 'https://example.com/__ws/auth');
		c.set('rel', 'v', { path: 'sub' });
		c.set('up', 'v', { path: '../elsewhere' });
		c.set('abs', 'v', { path: '/kept' });
		const out = c._serialize();
		expect(out[0]).toContain('; Path=/__ws/sub');
		expect(out[1]).toContain('; Path=/elsewhere');
		expect(out[2]).toContain('; Path=/kept');
	});

	it('requires explicit false to weaken protective defaults', () => {
		const c = createCookies(undefined, 'https://example.com/__ws/auth');
		c.set('session', 'abc', {
			path: '/',
			httpOnly: false,
			secure: false,
			sameSite: false
		});
		expect(c._serialize()).toEqual(['session=abc; Path=/']);
	});

	it('requires a path when setting or deleting cookies', () => {
		const c = createCookies(undefined, LOCAL_URL);
		// @ts-expect-error intentional missing path
		expect(() => c.set('session', 'abc')).toThrow('specify a `path`');
		// @ts-expect-error intentional missing path
		expect(() => c.delete('session')).toThrow('specify a `path`');
	});

	it('set() on the same name + path + domain overwrites', () => {
		const c = createCookies(undefined, LOCAL_URL);
		c.set('session', 'first', { path: '/', httpOnly: true });
		c.set('session', 'second', { path: '/', httpOnly: true });
		const out = c._serialize();
		expect(out).toHaveLength(1);
		expect(out[0]).toContain('session=second');
	});

	it('set() on the same name but different path does NOT overwrite', () => {
		const c = createCookies(undefined, LOCAL_URL);
		c.set('session', 'a', { path: '/' });
		c.set('session', 'b', { path: '/admin' });
		expect(c._serialize()).toHaveLength(2);
	});

	it('delete() emits a zero-Max-Age, expired Set-Cookie', () => {
		const c = createCookies('session=abc', LOCAL_URL);
		c.delete('session', { path: '/' });
		const out = c._serialize();
		expect(out).toHaveLength(1);
		expect(out[0]).toContain('session=');
		expect(out[0]).toContain('Max-Age=0');
		expect(out[0]).toContain('Expires=Thu, 01 Jan 1970');
		expect(out[0]).toContain('HttpOnly');
		expect(out[0]).toContain('SameSite=Lax');
		expect(c.get('session')).toBeUndefined();
	});

	it('_serialize() returns a fresh array (no mutation leakage)', () => {
		const c = createCookies(undefined, LOCAL_URL);
		c.set('a', '1', { path: '/' });
		const snapshot = c._serialize();
		c.set('b', '2', { path: '/' });
		expect(snapshot).toEqual(['a=1; Path=/; HttpOnly; SameSite=Lax']);
	});

	it('handles empty or missing cookie header', () => {
		const c = createCookies(undefined, LOCAL_URL);
		expect(c.getAll()).toEqual({});
		expect(c._serialize()).toEqual([]);
	});

	it('trims only ASCII space and horizontal tab on incoming cookie names', () => {
		const ascii = createCookies(' \t session \t = \t ok \t ', LOCAL_URL);
		expect(ascii.get('session')).toBe('ok');

		const padded = createCookies('\u00a0session=leading; session\u00a0=trailing; \u2000session=quad', LOCAL_URL);
		expect(padded.get('session')).toBeUndefined();
		expect(padded.get('\u00a0session')).toBe('leading');
		expect(padded.get('session\u00a0')).toBe('trailing');
		expect(padded.get('\u2000session')).toBe('quad');
		expect(padded.getAll()).toEqual({
			'\u00a0session': 'leading',
			'session\u00a0': 'trailing',
			'\u2000session': 'quad'
		});
	});
});

// - writeChunkWithBackpressure ---------------------------------------------

/**
 * Build a fake uWS HttpResponse that records every method call in order.
 * Tracks whether a call happens inside a cork callback so tests can assert
 * that every write is corked.
 */
function makeFakeRes({ writeReturns = [true], onWritableAction = 'never' } = {}) {
	const calls = [];
	let corked = 0;
	let writeIdx = 0;
	let writableCb = null;
	const res = {
		cork(fn) {
			calls.push({ name: 'cork:enter' });
			corked++;
			try {
				fn();
			} finally {
				corked--;
				calls.push({ name: 'cork:exit' });
			}
		},
		write(value) {
			const ok = writeReturns[Math.min(writeIdx, writeReturns.length - 1)];
			writeIdx++;
			calls.push({ name: 'write', value, corked: corked > 0, ok });
			return ok;
		},
		onWritable(fn) {
			calls.push({ name: 'onWritable', corked: corked > 0 });
			writableCb = fn;
			if (onWritableAction === 'immediate') fn();
		},
		trigger() {
			if (writableCb) writableCb();
		}
	};
	return { res, calls, get corkDepth() { return corked; } };
}

describe('onWritable', () => {
	afterEach(() => vi.useRealTimers());

	it('starts the native timeout again until a minute has passed without a writable event', () => {
		vi.useFakeTimers();
		const calls = [];
		let event;
		const res = { onWritable(fn) { event = fn; }, pause() { calls.push('pause'); }, resume() { calls.push('resume'); } };
		onWritable(res, () => false);
		vi.advanceTimersByTime(4000);
		expect(calls).toEqual(['pause', 'resume']);
		vi.advanceTimersByTime(40000);
		event(0);
		calls.length = 0;
		vi.advanceTimersByTime(59999);
		expect(calls).toHaveLength(2 * 14);
		vi.advanceTimersByTime(60000);
		expect(calls).toHaveLength(2 * 14);
		expect(vi.getTimerCount()).toBe(0);
	});

	it('leaves a response alone once its write is out or it has ended', () => {
		vi.useFakeTimers();
		let event;
		const res = { onWritable(fn) { event = fn; } };
		onWritable(res, () => true);
		event(0);
		expect(vi.getTimerCount()).toBe(0);
		onWritable(res, () => { stopWaiting(res); return false; });
		event(0);
		expect(vi.getTimerCount()).toBe(0);
	});
});

describe('writeChunkWithBackpressure', () => {
	it('writes inside cork and returns true synchronously when write succeeds', () => {
		const { res, calls } = makeFakeRes({ writeReturns: [true] });
		const result = writeChunkWithBackpressure(res, 'chunk');
		expect(result).toBe(true);
		expect(calls.map((c) => c.name)).toEqual(['cork:enter', 'write', 'cork:exit']);
		expect(calls[1].corked).toBe(true);
		expect(calls[1].value).toBe('chunk');
	});

	it('does not register onWritable when write succeeds', () => {
		const { res, calls } = makeFakeRes({ writeReturns: [true] });
		writeChunkWithBackpressure(res, 'chunk');
		expect(calls.some((c) => c.name === 'onWritable')).toBe(false);
	});

	it('registers onWritable when backpressure builds', () => {
		const { res, calls } = makeFakeRes({ writeReturns: [false] });
		const result = writeChunkWithBackpressure(res, 'chunk');
		expect(result).not.toBe(true);
		expect(result).toBeInstanceOf(Promise);
		const names = calls.map((c) => c.name);
		expect(names).toEqual(['cork:enter', 'write', 'cork:exit', 'onWritable']);
		res.trigger();
	});

	it('returned promise resolves true when onWritable fires', async () => {
		const { res } = makeFakeRes({ writeReturns: [false] });
		const result = writeChunkWithBackpressure(res, 'chunk', 1000);
		res.trigger();
		await expect(result).resolves.toBe(true);
	});

	it('cancels a drain, clears its deadline and leaves a later state owner untouched', async () => {
		vi.useFakeTimers();
		try {
			const { res } = makeFakeRes({ writeReturns: [false] });
			const cancelReader = vi.fn();
			const state = { cancelResponse: cancelReader };
			const result = writeChunkWithBackpressure(res, 'chunk', 1000, state);
			// The deadline and the renewal of the native one.
			expect(vi.getTimerCount()).toBe(2);
			state.cancelResponse();
			await expect(result).resolves.toBe(false);
			expect(cancelReader).toHaveBeenCalledOnce();
			expect(state.cancelResponse).toBe(cancelReader);
			expect(vi.getTimerCount()).toBe(0);
			const nextCancel = vi.fn();
			state.cancelResponse = nextCancel;
			res.trigger();
			expect(state.cancelResponse).toBe(nextCancel);
			expect(nextCancel).not.toHaveBeenCalled();
		} finally { vi.useRealTimers(); }
	});

	it('returned promise resolves false when the timeout elapses', async () => {
		vi.useFakeTimers();
		try {
			const { res } = makeFakeRes({ writeReturns: [false] });
			const result = writeChunkWithBackpressure(res, 'chunk', 50);
			vi.advanceTimersByTime(50);
			await expect(result).resolves.toBe(false);
		} finally {
			vi.useRealTimers();
		}
	});

	it('clears the drain timeout when onWritable fires first', async () => {
		vi.useFakeTimers();
		try {
			const { res } = makeFakeRes({ writeReturns: [false] });
			const result = writeChunkWithBackpressure(res, 'chunk', 50);
			res.trigger();
			await expect(result).resolves.toBe(true);
			vi.advanceTimersByTime(1000);
			await expect(result).resolves.toBe(true);
		} finally {
			vi.useRealTimers();
		}
	});

	it('onWritable callback returns true so uWS keeps the handler registered', () => {
		let cbReturn;
		const res = {
			cork(fn) { fn(); },
			write() { return false; },
			onWritable(fn) { cbReturn = fn(); }
		};
		writeChunkWithBackpressure(res, 'chunk', 1000);
		expect(cbReturn).toBe(true);
	});

	it.each([
		[200000, 5000], [200000, 7000], [200000, 100000],
		// Full after the large part, after its line end and in the middle of it, then after the first byte held back.
		[295904, 5000], [295905, 5000], [295906, 5000], [200000, 95906], [200000, 95908]
	])('has sent all of a large chunk when it resolves, with a socket that takes %i bytes, then %i per event', async (first, room) => {
		const chunk = randomBytes(300000);
		const written = [];
		let free = first;
		let left = 0; // in the buffer of uWS
		let event;
		const flush = () => {
			const bytes = Math.min(left, free);
			left -= bytes;
			free -= bytes;
			return left === 0;
		};
		const res = {
			cork(fn) { fn(); flush(); },
			write(bytes) {
				const empty = flush();
				written.push(Buffer.from(bytes));
				left += bytes.length;
				// A small write behind an empty buffer waits for the end of the cork.
				const ok = empty && (bytes.length < 16384 || flush());
				left += 2; // the line end of a chunk, which does not count for the result
				return ok;
			},
			onWritable(fn) { event = fn; }
		};
		const bytes = Buffer.from(chunk);
		let drained = null;
		writeChunkWithBackpressure(res, bytes).then((value) => { drained = value; });
		bytes.fill(0);
		for (let i = 0; i < 1000 && drained === null; i++) {
			free = room;
			event(0);
			await Promise.resolve();
		}
		expect(drained).toBe(true);
		expect(left).toBe(0);
		expect(Buffer.concat(written).equals(chunk)).toBe(true);
	});
});

// - drainCoalesced ---------------------------------------------------------

describe('drainCoalesced', () => {
	it('drains NaN values without mistaking them for replacements', () => {
		const pending = new Map([['a', NaN]]);
		const values = [];
		drainCoalesced(pending, (value) => { values.push(value); return 1; });
		expect(values).toEqual([NaN]);
		expect(pending.size).toBe(0);
	});

	it('keeps a replacement queued when a send returns backpressure or drop', () => {
		for (const status of [0, 2]) {
			const pending = new Map([['a', 1], ['b', 2]]);
			drainCoalesced(pending, () => { pending.set('a', 3); return status; });
			expect([...pending]).toEqual([['a', 3], ['b', 2]]);
			const values = [];
			drainCoalesced(pending, (value) => { values.push(value); return 1; });
			expect(values).toEqual([3, 2]);
		}
	});

	it('contains nested drains of one map and still drains independent maps', () => {
		const pending = new Map([['a', 1]]);
		const independent = new Map([['b', 2]]);
		const values = [];
		let nested = 0;
		drainCoalesced(pending, (value) => {
			drainCoalesced(pending, () => { nested++; return 1; });
			drainCoalesced(independent, (other) => {
				drainCoalesced(pending, () => { nested++; return 1; });
				values.push(other);
				return 1;
			});
			values.push(value);
			return 1;
		});
		expect(values).toEqual([2, 1]);
		expect(nested).toBe(0);
		expect(pending.size).toBe(0);
	});

	it('yields repeated replacement while still visiting unrelated keys', () => {
		const pending = new Map([['a', 1], ['b', 2]]);
		const visited = [];
		expect(drainCoalesced(pending, (value, key) => {
			visited.push(key);
			if (key === 'a') pending.set(key, value + 1);
			return 1;
		})).toBe(true);
		expect(visited).toEqual(['a', 'a', 'b']);
		expect([...pending]).toEqual([['a', 3]]);
	});

	it('bounds a callback that keeps appending new keys', () => {
		const pending = new Map([['a', 0]]);
		let calls = 0;
		expect(drainCoalesced(pending, (value) => {
			pending.set('next:' + ++calls, value + 1);
			return 1;
		})).toBe(true);
		expect(calls).toBe(2);
		expect([...pending.values()]).toEqual([2]);
	});
	it('drains a one-entry queue through drainCoalescedEntry exactly as drainCoalesced does', () => {
		// Differential: the same seeded send behaviour - statuses, same-key
		// replacements, appended keys, deletions and nested reentrant drains -
		// runs against both functions, which must make the same sends, return
		// the same truthiness and leave the same queue.
		function run(seed, drain) {
			let state = seed;
			const rand = (n) => { state = (state * 1103515245 + 12345) >>> 0; return (state >>> 8) % n; };
			const pending = new Map([['k', 0]]);
			const sends = [];
			let counter = 1;
			const send = (value, key) => {
				sends.push([key, value]);
				if (sends.length > 40) return 2;
				const action = rand(8);
				if (action === 0) pending.set(key, counter++);
				else if (action === 1) pending.set('n' + counter, counter++);
				else if (action === 2) pending.delete(key);
				else if (action === 3) drainCoalesced(pending, () => 1);
				else if (action === 4) { pending.set(key, counter++); pending.set('n' + counter, counter++); }
				const status = rand(6);
				return status === 0 ? 0 : status === 1 ? 2 : 1;
			};
			const result = drain(pending, send);
			return { sends, yielded: !!result, left: [...pending] };
		}
		for (let seed = 1; seed <= 4000; seed++) {
			const general = run(seed, (pending, send) => drainCoalesced(pending, send));
			const entry = run(seed, (pending, send) => drainCoalescedEntry(pending, 'k', 0, send));
			expect(entry, 'seed ' + seed).toEqual(general);
		}
	});

	it('defers to the general drain inside an active drain', () => {
		const pending = new Map([['k', 1]]);
		const outer = new Map([['o', 1]]);
		const sends = [];
		drainCoalesced(outer, () => {
			expect(drainCoalescedEntry(pending, 'k', 1, (value) => { sends.push(value); return 1; })).toBeFalsy();
			return 1;
		});
		expect(sends).toEqual([1]);
		expect(pending.size).toBe(0);
		// Reentrant on its own queue: only enqueues, as drainCoalesced does.
		const self = new Map([['k', 1]]);
		const inner = [];
		drainCoalescedEntry(self, 'k', 1, () => {
			drainCoalescedEntry(self, 'k', 1, (value) => { inner.push(value); return 1; });
			return 1;
		});
		expect(inner).toEqual([]);
		expect(self.size).toBe(0);
	});

	it('releases the active drain after a callback throws', () => {
		const pending = new Map([['a', 1]]);
		expect(() => drainCoalesced(pending, () => { throw new Error('send failed'); })).toThrow('send failed');
		const values = [];
		drainCoalesced(pending, (value) => { values.push(value); return 1; });
		expect(values).toEqual([1]);
		expect(pending.size).toBe(0);
	});

	// uWS send-status contract (see platform.js): 1 = sent clean, 0 = enqueued
	// behind backpressure (accepted, delivered in order, socket now under
	// pressure), 2 = dropped past maxBackpressure. drainCoalesced continues on a
	// clean send and stops on backpressure or drop.
	const SUCCESS = 1;
	const BACKPRESSURE = 0;
	const DROPPED = 2;

	function makeSender(results) {
		const sent = [];
		const queue = results.slice();
		return {
			sent,
			send: (value) => {
				sent.push(value);
				return queue.length ? queue.shift() : SUCCESS;
			}
		};
	}

	it('is a no-op on an empty map', () => {
		const pending = new Map();
		const { sent, send } = makeSender([]);
		drainCoalesced(pending, send);
		expect(sent).toEqual([]);
		expect(pending.size).toBe(0);
	});

	it('sends every entry in insertion order on a clean drain', () => {
		const pending = new Map([
			['a', 1],
			['b', 2],
			['c', 3]
		]);
		const { sent, send } = makeSender([SUCCESS, SUCCESS, SUCCESS]);
		drainCoalesced(pending, send);
		expect(sent).toEqual([1, 2, 3]);
		expect(pending.size).toBe(0);
	});

	it('preserves the original slot when a key is overwritten', () => {
		// Reproduces the latest-wins, order-stable contract: setting an existing
		// key replaces the value but keeps the slot. A user calling sendCoalesced
		// rapid-fire on the same key never reorders the rest of the queue.
		const pending = new Map();
		pending.set('a', 1);
		pending.set('b', 2);
		pending.set('a', 99);
		const { sent, send } = makeSender([SUCCESS, SUCCESS]);
		drainCoalesced(pending, send);
		expect(sent).toEqual([99, 2]);
	});

	it('stops on DROPPED and leaves the entry in the map for retry', () => {
		const pending = new Map([
			['a', 1],
			['b', 2],
			['c', 3]
		]);
		const { sent, send } = makeSender([SUCCESS, DROPPED]);
		drainCoalesced(pending, send);
		expect(sent).toEqual([1, 2]);
		expect([...pending]).toEqual([
			['b', 2],
			['c', 3]
		]);
	});

	it('removes the entry on BACKPRESSURE but stops pumping', () => {
		// BACKPRESSURE means uWS accepted the bytes into its buffer. The entry is
		// effectively delivered and can be removed, but we stop sending more so
		// the kernel has a chance to drain before we keep pushing.
		const pending = new Map([
			['a', 1],
			['b', 2],
			['c', 3]
		]);
		const { sent, send } = makeSender([SUCCESS, BACKPRESSURE]);
		drainCoalesced(pending, send);
		expect(sent).toEqual([1, 2]);
		expect([...pending]).toEqual([['c', 3]]);
	});

	it('resumes from where it stopped on the next call', () => {
		const pending = new Map([
			['a', 1],
			['b', 2],
			['c', 3]
		]);
		const first = makeSender([DROPPED]);
		drainCoalesced(pending, first.send);
		expect(first.sent).toEqual([1]);
		expect([...pending]).toEqual([
			['a', 1],
			['b', 2],
			['c', 3]
		]);

		const second = makeSender([SUCCESS, SUCCESS, SUCCESS]);
		drainCoalesced(pending, second.send);
		expect(second.sent).toEqual([1, 2, 3]);
		expect(pending.size).toBe(0);
	});

	it('overwrites coalesce target across a stalled drain', () => {
		// First flush hits backpressure and leaves 'a' pending. A new
		// sendCoalesced on the same key updates the value in place. The next
		// drain delivers the latest value, not the stale one.
		const pending = new Map();
		pending.set('a', 'v1');
		const stalled = makeSender([DROPPED]);
		drainCoalesced(pending, stalled.send);
		expect(stalled.sent).toEqual(['v1']);

		pending.set('a', 'v2');
		const resumed = makeSender([SUCCESS]);
		drainCoalesced(pending, resumed.send);
		expect(resumed.sent).toEqual(['v2']);
		expect(pending.size).toBe(0);
	});

	it('only invokes send for the latest value when serialization is deferred', () => {
		// Models the lazy-stringify path the platform method uses: the map
		// holds the unserialized triple, the send callback does the work.
		// Rapid overwrites on a single key must materialize exactly once.
		const pending = new Map();
		const stringify = vi.fn((m) => JSON.stringify(m));
		const send = (msg) => { stringify(msg); return SUCCESS; };

		pending.set('price', { v: 1 });
		pending.set('price', { v: 2 });
		pending.set('price', { v: 3 });

		drainCoalesced(pending, send);
		expect(stringify).toHaveBeenCalledTimes(1);
		expect(stringify).toHaveBeenCalledWith({ v: 3 });
	});
});

// - resolvePressureThresholds ----------------------------------------------

// Gated like every built-fixture import: the built module chain loads the
// native uWS binary at import time, and a machine without it skips rather
// than fails.
(hasUWS ? describe : describe.skip)('resolvePressureThresholds', () => {
	// The source module sits behind the build-time env define, so the built
	// fixture is the importable form of the same code (house pattern). Built
	// here, not assumed: a stale build/ would bind these cases to code that
	// is not under test.
	let resolvePressureThresholds;
	beforeAll(async () => {
		const { buildFixtureOnce } = await import('./helpers/fixture-build.js');
		expect(buildFixtureOnce(), 'fixture failed to build').toBe(true);
		({ resolvePressureThresholds } = await import('./fixture/build/handler/pressure-metrics.js'));
	}, 400000);

	it('reads a null threshold as absent, keeping the numeric default', () => {
		// A JSON round trip writes an unset option as null. A merge that let
		// null replace the numeric default would hand the comparators a
		// threshold that coerces to 0 - `sample >= null` is true on every
		// sample - so a healthy worker would report that signal permanently.
		const defaults = resolvePressureThresholds(undefined);
		const resolved = resolvePressureThresholds({ memoryHeapUsedRatio: null, publishRatePerSec: 25000 });
		expect(resolved.memoryHeapUsedRatio).toBe(defaults.memoryHeapUsedRatio);
		expect(typeof resolved.memoryHeapUsedRatio).toBe('number');
		expect(resolved.publishRatePerSec).toBe(25000);
		// The fold is what keeps the reason machine honest: with the default
		// held, a calm sample stays NONE instead of firing MEMORY forever.
		expect(computePressureReason(
			{ heapUsedRatio: 0.1, publishRate: 100, subscriberRatio: 5 },
			resolved
		)).toBe('NONE');
	});

	it('keeps the documented false disable and numeric tuning', () => {
		const resolved = resolvePressureThresholds({ memoryHeapUsedRatio: false });
		expect(resolved.memoryHeapUsedRatio).toBe(false);
	});
});

// - computePressureReason --------------------------------------------------

describe('computePressureReason', () => {
	const thresholds = {
		memoryHeapUsedRatio: 0.85,
		publishRatePerSec: 10000,
		subscriberRatio: 50
	};
	const calm = { heapUsedRatio: 0.4, publishRate: 100, subscriberRatio: 5 };

	it('returns NONE when every signal is below its threshold', () => {
		expect(computePressureReason(calm, thresholds)).toBe('NONE');
	});

	it('returns MEMORY when heap usage crosses the threshold alone', () => {
		expect(computePressureReason(
			{ ...calm, heapUsedRatio: 0.9 },
			thresholds
		)).toBe('MEMORY');
	});

	it('returns PUBLISH_RATE when only the publish rate crosses', () => {
		expect(computePressureReason(
			{ ...calm, publishRate: 12000 },
			thresholds
		)).toBe('PUBLISH_RATE');
	});

	it('returns SUBSCRIBERS when only the subscriber ratio crosses', () => {
		expect(computePressureReason(
			{ ...calm, subscriberRatio: 80 },
			thresholds
		)).toBe('SUBSCRIBERS');
	});

	it('precedence: MEMORY beats PUBLISH_RATE and SUBSCRIBERS', () => {
		expect(computePressureReason(
			{ heapUsedRatio: 0.9, publishRate: 50000, subscriberRatio: 200 },
			thresholds
		)).toBe('MEMORY');
	});

	it('precedence: PUBLISH_RATE beats SUBSCRIBERS', () => {
		expect(computePressureReason(
			{ heapUsedRatio: 0.4, publishRate: 50000, subscriberRatio: 200 },
			thresholds
		)).toBe('PUBLISH_RATE');
	});

	it('triggers on equality (>=)', () => {
		expect(computePressureReason(
			{ heapUsedRatio: 0.85, publishRate: 0, subscriberRatio: 0 },
			thresholds
		)).toBe('MEMORY');
		expect(computePressureReason(
			{ heapUsedRatio: 0, publishRate: 10000, subscriberRatio: 0 },
			thresholds
		)).toBe('PUBLISH_RATE');
		expect(computePressureReason(
			{ heapUsedRatio: 0, publishRate: 0, subscriberRatio: 50 },
			thresholds
		)).toBe('SUBSCRIBERS');
	});

	it('respects per-signal disable via false', () => {
		// Memory disabled - even Infinity heap usage cannot fire MEMORY.
		// Publish rate fires instead.
		expect(computePressureReason(
			{ heapUsedRatio: Infinity, publishRate: 12000, subscriberRatio: 0 },
			{ ...thresholds, memoryHeapUsedRatio: false }
		)).toBe('PUBLISH_RATE');
	});

	it('returns NONE when every threshold is disabled, regardless of input', () => {
		expect(computePressureReason(
			{ heapUsedRatio: 0.99, publishRate: 1e9, subscriberRatio: 1e9 },
			{ memoryHeapUsedRatio: false, publishRatePerSec: false, subscriberRatio: false }
		)).toBe('NONE');
	});

	it('a single disabled signal does not block the others', () => {
		// Subscribers disabled, memory below, publish rate above - PUBLISH_RATE wins.
		expect(computePressureReason(
			{ heapUsedRatio: 0.4, publishRate: 12000, subscriberRatio: 9999 },
			{ ...thresholds, subscriberRatio: false }
		)).toBe('PUBLISH_RATE');
	});
});

// - nextTopicSeq -----------------------------------------------------------

describe('nextTopicSeq', () => {
	it('starts at 1 for an unseen topic', () => {
		const map = new Map();
		expect(nextTopicSeq(map, 'todos')).toBe(1);
	});

	it('increments monotonically per topic', () => {
		const map = new Map();
		expect(nextTopicSeq(map, 'todos')).toBe(1);
		expect(nextTopicSeq(map, 'todos')).toBe(2);
		expect(nextTopicSeq(map, 'todos')).toBe(3);
	});

	it('keeps independent counters per topic', () => {
		const map = new Map();
		expect(nextTopicSeq(map, 'a')).toBe(1);
		expect(nextTopicSeq(map, 'b')).toBe(1);
		expect(nextTopicSeq(map, 'a')).toBe(2);
		expect(nextTopicSeq(map, 'b')).toBe(2);
		expect(nextTopicSeq(map, 'c')).toBe(1);
	});

	it('persists state in the supplied map', () => {
		const map = new Map();
		nextTopicSeq(map, 'todos');
		nextTopicSeq(map, 'todos');
		expect(map.get('todos')).toBe(2);
	});

	it('does not touch other map entries', () => {
		const map = new Map([['untouched', 99]]);
		nextTopicSeq(map, 'todos');
		expect(map.get('untouched')).toBe(99);
	});
});

// - completeEnvelope -------------------------------------------------------

describe('completeEnvelope', () => {
	const prefix = '{"topic":"chat","event":"created","data":';

	it('completes an envelope without a seq when seq is null', () => {
		const out = completeEnvelope(prefix, { id: 1 }, null);
		expect(out).toBe('{"topic":"chat","event":"created","data":{"id":1}}');
		expect(JSON.parse(out)).toEqual({ topic: 'chat', event: 'created', data: { id: 1 } });
	});

	it('completes an envelope without a seq when seq is undefined', () => {
		const out = completeEnvelope(prefix, { id: 1 }, undefined);
		expect(out).toBe('{"topic":"chat","event":"created","data":{"id":1}}');
	});

	it('appends ,"seq":N before the closing brace when seq is a number', () => {
		const out = completeEnvelope(prefix, { id: 1 }, 7);
		expect(out).toBe('{"topic":"chat","event":"created","data":{"id":1},"seq":7}');
		expect(JSON.parse(out)).toEqual({ topic: 'chat', event: 'created', data: { id: 1 }, seq: 7 });
	});

	it('handles a seq of 0 as a real value (does not omit)', () => {
		// Defensive: 0 is not the disable sentinel; null/undefined is.
		const out = completeEnvelope(prefix, null, 0);
		expect(out).toBe('{"topic":"chat","event":"created","data":null,"seq":0}');
		expect(JSON.parse(out).seq).toBe(0);
	});

	it('handles undefined and null data identically (both serialize to null)', () => {
		expect(completeEnvelope(prefix, undefined, 1))
			.toBe('{"topic":"chat","event":"created","data":null,"seq":1}');
		expect(completeEnvelope(prefix, null, 1))
			.toBe('{"topic":"chat","event":"created","data":null,"seq":1}');
	});

	it('round-trips with nextTopicSeq for an end-to-end stamping flow', () => {
		// Models the production hot path: an empty map, an envelope prefix,
		// and a publish that allocates the next seq and bakes it into the
		// wire string. Three publishes to two topics should produce three
		// independently-monotonic seqs.
		const seqs = new Map();
		const wire = (topic, data) => {
			const p = '{"topic":"' + topic + '","event":"x","data":';
			return completeEnvelope(p, data, nextTopicSeq(seqs, topic));
		};

		expect(JSON.parse(wire('a', { v: 1 })).seq).toBe(1);
		expect(JSON.parse(wire('b', { v: 1 })).seq).toBe(1);
		expect(JSON.parse(wire('a', { v: 2 })).seq).toBe(2);
	});
});

// - esc --------------------------------------------------------------------

describe('esc', () => {
	it('quotes a plain identifier', () => {
		expect(esc('chat')).toBe('"chat"');
		expect(esc('todos')).toBe('"todos"');
	});

	it('accepts characters that are valid in JSON strings', () => {
		expect(esc('a-b_c.d:e/f')).toBe('"a-b_c.d:e/f"');
		expect(esc('__presence:room1')).toBe('"__presence:room1"');
		expect(esc('Hello, world!')).toBe('"Hello, world!"');
	});

	it('accepts an empty string', () => {
		expect(esc('')).toBe('""');
	});

	it('accepts unicode (non-ASCII printable)', () => {
		expect(esc('café')).toBe('"café"');
	});

	it('throws on a double quote', () => {
		expect(() => esc('a"b')).toThrow(/invalid character at index 1/);
	});

	it('throws on a backslash', () => {
		expect(() => esc('a\\b')).toThrow(/invalid character at index 1/);
	});

	it('throws on a control character (0)', () => {
		expect(() => esc('a\x00b')).toThrow(/invalid character at index 1/);
	});

	it('throws on a control character (newline)', () => {
		expect(() => esc('line1\nline2')).toThrow(/invalid character at index 5/);
	});

	it('throws on a control character (tab)', () => {
		expect(() => esc('col\tnext')).toThrow(/invalid character at index 3/);
	});

	it('throws on DEL (0x7f) only via the upper bound? No: DEL is allowed (>= 32)', () => {
		expect(esc('\x7f')).toBe('"\x7f"');
	});

	it('output is valid JSON when wrapped', () => {
		const out = '{' + esc('topic') + ':' + esc('chat') + '}';
		expect(JSON.parse(out)).toEqual({ topic: 'chat' });
	});
});

// - isValidWireTopic -------------------------------------------------------

describe('isValidWireTopic', () => {
	it('accepts a plain topic', () => {
		expect(isValidWireTopic('chat')).toBe(true);
		expect(isValidWireTopic('todos')).toBe(true);
		expect(isValidWireTopic('a')).toBe(true);
	});

	it('accepts namespaced topics', () => {
		expect(isValidWireTopic('__presence:room1')).toBe(true);
		expect(isValidWireTopic('chat:user-42')).toBe(true);
	});

	it('rejects empty string', () => {
		expect(isValidWireTopic('')).toBe(false);
	});

	it('rejects topics longer than 256 chars', () => {
		expect(isValidWireTopic('a'.repeat(256))).toBe(true);
		expect(isValidWireTopic('a'.repeat(257))).toBe(false);
	});

	it('rejects non-string inputs', () => {
		expect(isValidWireTopic(undefined)).toBe(false);
		expect(isValidWireTopic(null)).toBe(false);
		expect(isValidWireTopic(123)).toBe(false);
		expect(isValidWireTopic({})).toBe(false);
		expect(isValidWireTopic([])).toBe(false);
		expect(isValidWireTopic(true)).toBe(false);
	});

	it('rejects topics with control characters', () => {
		expect(isValidWireTopic('a\x00b')).toBe(false);
		expect(isValidWireTopic('a\nb')).toBe(false);
		expect(isValidWireTopic('a\rb')).toBe(false);
		expect(isValidWireTopic('a\tb')).toBe(false);
		expect(isValidWireTopic('\x01')).toBe(false);
		expect(isValidWireTopic('\x1f')).toBe(false);
	});

	it('accepts space and printable chars at the boundary', () => {
		expect(isValidWireTopic(' ')).toBe(true);
		expect(isValidWireTopic('!')).toBe(true);
		expect(isValidWireTopic('~')).toBe(true);
	});

	it('rejects DEL (0x7F) outside the printable-ASCII window by default', () => {
		expect(isValidWireTopic('\x7f')).toBe(false);
		// DEL falls outside printable-ASCII (0x20-0x7E) so the strict
		// default rejects it; the non-ASCII opt-in relaxes the upper
		// bound, matching pre-fix behavior for callers that need it.
		expect(isValidWireTopic('\x7f', true)).toBe(true);
	});

	// The wire-accept set must match esc()'s rejection set. Pre-fix, a
	// client could subscribe to topic '"' (passes wire), and any later
	// platform.publish('"', ...) crashed because envelopePrefix calls
	// esc(topic) which throws on charCode 34/92.
	it('rejects topics containing " or \\\\ (matches esc() rejection set)', () => {
		expect(isValidWireTopic('"')).toBe(false);
		expect(isValidWireTopic('\\')).toBe(false);
		expect(isValidWireTopic('a"b')).toBe(false);
		expect(isValidWireTopic('a\\b')).toBe(false);
		expect(isValidWireTopic('chat\\room')).toBe(false);
	});

	// Default (allowNonAscii=false) rejects anything outside printable
	// ASCII so look-alike attacks on dashboard renderers and admin UIs
	// are closed at the wire boundary. The opt-in second arg restores
	// pre-fix behavior for apps that legitimately use non-ASCII names.
	describe('non-ASCII rejection (default printable-ASCII)', () => {
		it('rejects U+2028 line separator and U+2029 paragraph separator', () => {
			expect(isValidWireTopic('chat\u2028')).toBe(false);
			expect(isValidWireTopic('chat\u2029')).toBe(false);
		});

		it('rejects U+202E right-to-left override (BiDi spoofing)', () => {
			expect(isValidWireTopic('admin\u202e')).toBe(false);
		});

		it('rejects U+FEFF byte-order mark', () => {
			expect(isValidWireTopic('chat\ufeff')).toBe(false);
			expect(isValidWireTopic('\ufeffchat')).toBe(false);
		});

		it('rejects ordinary non-ASCII characters by default', () => {
			expect(isValidWireTopic('chat:Jose')).toBe(true);
			expect(isValidWireTopic('chat:Jos\u00e9')).toBe(false);
			expect(isValidWireTopic('chat:emoji-room')).toBe(true);
			expect(isValidWireTopic('chat:emoji-\u{1F600}')).toBe(false);
		});

		it('accepts non-ASCII when explicitly opted in', () => {
			expect(isValidWireTopic('chat\u2028', true)).toBe(true);
			expect(isValidWireTopic('chat:Jos\u00e9', true)).toBe(true);
		});

		it('still rejects control bytes / quote / backslash even with allowNonAscii=true', () => {
			expect(isValidWireTopic('chat\x00', true)).toBe(false);
			expect(isValidWireTopic('chat"x', true)).toBe(false);
			expect(isValidWireTopic('chat\\x', true)).toBe(false);
		});
	});

	// The cap counts UTF-16 code units on BOTH lanes, deliberately. The
	// server-side maxTopicLength caps in the cursor and throttle plugins read
	// `topic.length` against the same default of 256, so a wire boundary that
	// counted code points instead would admit up to 512 units and hand a
	// client-named topic to a plugin that then refuses it - throttle by
	// throwing out of the app's publish call, cursor by dropping every frame
	// with no signal. Widening the ceiling is not free until those move too.
	describe('length cap counts UTF-16 code units on both lanes', () => {
		const emoji = '\u{1F600}';

		it('measures an astral name in units, not code points', () => {
			expect(emoji.length, 'the fixture must be a surrogate pair for this to test anything').toBe(2);
			// 128 pairs is 256 units; the 129th crosses the cap even though the
			// name is only 129 characters as a human would count them.
			expect(isValidWireTopic(emoji.repeat(128), true)).toBe(true);
			expect(isValidWireTopic(emoji.repeat(129), true)).toBe(false);
		});

		it('never accepts more units than the narrowest downstream cap', () => {
			// 200 pairs plus 56 ASCII characters is 456 units. A code-point count
			// would have called that 256 and let it through.
			expect(isValidWireTopic(emoji.repeat(200) + 'a'.repeat(56), true)).toBe(false);
		});

		it('applies the same cap with and without the opt-in', () => {
			expect(isValidWireTopic('a'.repeat(256))).toBe(true);
			expect(isValidWireTopic('a'.repeat(257))).toBe(false);
			expect(isValidWireTopic('a'.repeat(256), true)).toBe(true);
			expect(isValidWireTopic('a'.repeat(257), true)).toBe(false);
		});
	});

	// An unpaired surrogate is not encodable as UTF-8, so it becomes U+FFFD on
	// the way out of the socket. On the wire lane that breaks egress: the
	// `subscribed` ack and every published frame carry a name the client's own
	// dispatch does not recognise, so the subscription delivers nothing. On the
	// server-named platform lane the client never sees anything but the
	// replaced form, so it holds no name that could unsubscribe again.
	describe('unpaired surrogates', () => {
		it('accepts a well-formed surrogate pair when opted in', () => {
			expect(isValidWireTopic('chat:\u{1F600}', true)).toBe(true);
			expect(isValidWireTopic('\u{1F600}', true)).toBe(true);
		});

		it('rejects a lone high surrogate', () => {
			expect(isValidWireTopic('chat:\ud83d', true)).toBe(false);
			expect(isValidWireTopic('\ud83dchat', true)).toBe(false);
		});

		it('rejects a lone low surrogate', () => {
			expect(isValidWireTopic('chat:\ude00', true)).toBe(false);
			expect(isValidWireTopic('\ude00chat', true)).toBe(false);
		});

		it('rejects a high surrogate followed by a non-low unit', () => {
			expect(isValidWireTopic('chat:\ud83da', true)).toBe(false);
			expect(isValidWireTopic('chat:\ud83d\ud83d', true)).toBe(false);
		});

		it('rejects a reversed pair', () => {
			expect(isValidWireTopic('chat:\ude00\ud83d', true)).toBe(false);
		});

		it('rejects surrogates under the printable-ASCII default too', () => {
			expect(isValidWireTopic('chat:\ud83d')).toBe(false);
			expect(isValidWireTopic('chat:\u{1F600}')).toBe(false);
		});
	});

});

// A predicate asserted against string literals proves the function, not the
// path a client can actually walk to it. Raw malformed UTF-8 never gets there -
// the frame is decoded before the topic is read, so bad bytes are already
// U+FFFD by then - which leaves exactly one route: a JSON `\uD83D` escape,
// which parses to a lone surrogate without ever being ill-formed UTF-8 on the
// wire. These drive that frame over a real socket and assert on what the CLIENT
// receives back.
//
// The server here is the published `./testing` harness rather than the built
// runtime, because reaching this branch needs `allowNonAsciiTopics`, which the
// production fixture bakes in at build time and no fixture variant enables.
// The harness calls the same `isValidWireTopic` from the same module the
// production wire path calls, with the same flag in the same argument, so
// mutating the validator turns these red.

const describeUWS = hasUWS ? describe : describe.skip;

describeUWS('isValidWireTopic over a real socket', () => {
	/** @type {any} */
	let server = null;
	/** @type {any} */
	let client = null;

	afterEach(async () => {
		try { client?.terminate(); } catch { /* already gone */ }
		client = null;
		await server?.close();
		server = null;
	});

	/**
	 * Boot a server with the non-ASCII opt-in on and return a connected client.
	 * @returns {Promise<any>}
	 */
	async function bootWidened() {
		const { createTestServer } = await import('../src/testing.js');
		server = await createTestServer({ allowNonAsciiTopics: true, handler: {} });
		const wsMod = await import('ws');
		const WebSocket = wsMod.WebSocket ?? wsMod.default;
		client = new WebSocket(server.wsUrl);
		/** @type {any[]} */
		const frames = [];
		client.on('message', (data) => {
			try { frames.push(JSON.parse(data.toString())); } catch { /* non-JSON frame */ }
		});
		await new Promise((resolve, reject) => {
			client.on('open', resolve);
			client.on('error', reject);
		});
		return frames;
	}

	/**
	 * Poll the recorded frames for the answer to one `ref`.
	 * @param {any[]} frames
	 * @param {string} ref
	 */
	async function answerFor(frames, ref) {
		const deadline = Date.now() + 1000;
		for (;;) {
			const hit = frames.find((f) => f && f.ref === ref);
			if (hit) return hit;
			if (Date.now() >= deadline) return null;
			await new Promise((r) => setTimeout(r, 10));
		}
	}

	it('denies a subscribe whose topic carries a lone surrogate escape', async () => {
		const frames = await bootWidened();
		// Sent as raw frame text, not JSON.stringify of a JS string, so the
		// escape a hostile client would type is what actually goes on the wire.
		client.send('{"type":"subscribe","topic":"chat:\\ud83d","ref":"lone"}');
		const answer = await answerFor(frames, 'lone');
		expect(answer, 'the server must answer a subscribe carrying a ref').not.toBeNull();
		expect(answer.type).toBe('subscribe-denied');
		expect(answer.reason).toBe('INVALID_TOPIC');
	});

	it('accepts the same name once the surrogate pair is complete', async () => {
		const frames = await bootWidened();
		client.send('{"type":"subscribe","topic":"chat:\\ud83d\\ude00","ref":"pair"}');
		const answer = await answerFor(frames, 'pair');
		expect(answer, 'the server must answer a subscribe carrying a ref').not.toBeNull();
		// The refusal above is the surrogate rule talking and not a blanket
		// rejection of everything above ASCII.
		expect(answer.type).toBe('subscribed');
		expect(answer.topic).toBe('chat:\u{1F600}');
	});

	it('denies a name over the unit cap that a code-point count would admit', async () => {
		const frames = await bootWidened();
		// 200 astral symbols is 400 UTF-16 units but only 200 characters, so a
		// code-point ceiling would let this through and hand the plugin-side
		// maxTopicLength caps a name they measure at 405 and refuse.
		const topic = 'chat:' + '\\ud83d\\ude00'.repeat(200);
		client.send(`{"type":"subscribe","topic":"${topic}","ref":"long"}`);
		const answer = await answerFor(frames, 'long');
		expect(answer, 'the server must answer a subscribe carrying a ref').not.toBeNull();
		expect(answer.type).toBe('subscribe-denied');
		expect(answer.reason).toBe('INVALID_TOPIC');
	});
});

// - createScopedTopic ------------------------------------------------------

describe('createTopicHelperCache', () => {
	function recorder() {
		const calls = [];
		const fn = (topic, event, data) => { calls.push({ topic, event, data }); return calls.length; };
		return { fn, calls };
	}

	it('returns a referentially-stable helper per name', () => {
		const { fn } = recorder();
		const get = createTopicHelperCache(fn);
		expect(get('chat')).toBe(get('chat'));       // same name -> same object
		expect(get('chat')).not.toBe(get('room'));   // different names -> distinct
	});

	it('a cached helper forwards exactly like createScopedTopic', () => {
		const { fn, calls } = recorder();
		const get = createTopicHelperCache(fn);
		get('chat').publish('typing', { u: 'a' });
		get('chat').created({ id: 1 });
		get('chat').increment(2);
		expect(calls).toEqual([
			{ topic: 'chat', event: 'typing', data: { u: 'a' } },
			{ topic: 'chat', event: 'created', data: { id: 1 } },
			{ topic: 'chat', event: 'increment', data: 2 }
		]);
	});

	it('evicts the oldest key at the cap (true LRU)', () => {
		const { fn } = recorder();
		const get = createTopicHelperCache(fn, 2);
		const a = get('a');
		get('b');
		get('c'); // overflows cap 2 -> evicts 'a' (oldest)
		expect(get('a')).not.toBe(a); // 'a' was evicted -> rebuilt to a new identity
		expect(get('c')).toBe(get('c')); // 'c' still cached
	});

	it('a hit moves the key to most-recent so it survives eviction', () => {
		const { fn } = recorder();
		const get = createTopicHelperCache(fn, 2);
		const a = get('a');
		const b = get('b');
		get('a');  // touch 'a' -> now most-recent; 'b' becomes the oldest
		get('c');  // overflow cap 2 -> evicts 'b' (oldest), keeps 'a'
		expect(get('a')).toBe(a);     // 'a' survived
		expect(get('b')).not.toBe(b); // 'b' was evicted -> rebuilt to a new identity
	});

	it('keeps per-publish-binding caches isolated', () => {
		const one = recorder();
		const two = recorder();
		const getOne = createTopicHelperCache(one.fn);
		const getTwo = createTopicHelperCache(two.fn);
		getOne('chat').publish('e', 1);
		getTwo('chat').publish('e', 2);
		expect(one.calls).toEqual([{ topic: 'chat', event: 'e', data: 1 }]);
		expect(two.calls).toEqual([{ topic: 'chat', event: 'e', data: 2 }]);
		expect(getOne('chat')).not.toBe(getTwo('chat')); // bound to different publish fns
	});
});

describe('createScopedTopic', () => {
	function recorder() {
		const calls = [];
		const fn = (topic, event, data) => {
			calls.push({ topic, event, data });
			return calls.length;
		};
		return { fn, calls };
	}

	it('exposes the documented surface', () => {
		const { fn } = recorder();
		const t = createScopedTopic(fn, 'chat');
		expect(typeof t.publish).toBe('function');
		expect(typeof t.created).toBe('function');
		expect(typeof t.updated).toBe('function');
		expect(typeof t.deleted).toBe('function');
		expect(typeof t.set).toBe('function');
		expect(typeof t.increment).toBe('function');
		expect(typeof t.decrement).toBe('function');
	});

	it('publish forwards to publish(name, event, data)', () => {
		const { fn, calls } = recorder();
		const t = createScopedTopic(fn, 'chat');
		t.publish('typing', { user: 'a' });
		expect(calls).toEqual([{ topic: 'chat', event: 'typing', data: { user: 'a' } }]);
	});

	it('forwards publish options through every scoped spelling', () => {
		const calls = [];
		const t = createScopedTopic((topic, event, data, options) => calls.push({ topic, event, data, options }), 'clustered');
		const unsequenced = { seq: false };
		const authoritative = { seq: 9, relay: false };
		t.publish('custom', 1, unsequenced);
		t.created(2, authoritative);
		t.updated(3, unsequenced);
		t.deleted(4, authoritative);
		t.set(5, unsequenced);
		t.increment(6, authoritative);
		t.decrement(7, unsequenced);
		expect(calls.map((call) => call.options)).toEqual([
			unsequenced, authoritative, unsequenced, authoritative,
			unsequenced, authoritative, unsequenced
		]);
	});

	it('created/updated/deleted use fixed event names', () => {
		const { fn, calls } = recorder();
		const t = createScopedTopic(fn, 'todos');
		t.created({ id: 1 });
		t.updated({ id: 1, name: 'changed' });
		t.deleted({ id: 1 });
		expect(calls).toEqual([
			{ topic: 'todos', event: 'created', data: { id: 1 } },
			{ topic: 'todos', event: 'updated', data: { id: 1, name: 'changed' } },
			{ topic: 'todos', event: 'deleted', data: { id: 1 } }
		]);
	});

	it('set forwards the value as data', () => {
		const { fn, calls } = recorder();
		const t = createScopedTopic(fn, 'counter');
		t.set(42);
		expect(calls).toEqual([{ topic: 'counter', event: 'set', data: 42 }]);
	});

	it('increment / decrement default to amount=1', () => {
		const { fn, calls } = recorder();
		const t = createScopedTopic(fn, 'counter');
		t.increment();
		t.decrement();
		t.increment(5);
		t.decrement(2);
		expect(calls).toEqual([
			{ topic: 'counter', event: 'increment', data: 1 },
			{ topic: 'counter', event: 'decrement', data: 1 },
			{ topic: 'counter', event: 'increment', data: 5 },
			{ topic: 'counter', event: 'decrement', data: 2 }
		]);
	});

	it('binds the same name across all methods', () => {
		const { fn, calls } = recorder();
		const t = createScopedTopic(fn, 'fixed-name');
		t.created(1); t.updated(2); t.deleted(3); t.set(4); t.increment(); t.decrement();
		for (const c of calls) expect(c.topic).toBe('fixed-name');
	});

	it('returns the underlying publish result', () => {
		const { fn } = recorder();
		const t = createScopedTopic(fn, 'x');
		expect(t.publish('e', 1)).toBe(1);
		expect(t.created(1)).toBe(2);
	});
});

// - isOriginAllowed --------------------------------------------------------

describe('isOriginAllowed', () => {
	const baseCtx = { isTls: false, hasUpgradeHook: false };

	describe('wildcard', () => {
		it('accepts any origin when allowedOrigins is *', () => {
			const ctx = { ...baseCtx, allowedOrigins: '*' };
			expect(isOriginAllowed('https://anywhere.com', { host: 'a.b' }, ctx)).toBe(true);
			expect(isOriginAllowed(undefined, {}, ctx)).toBe(true);
			expect(isOriginAllowed('not a url', {}, ctx)).toBe(true);
		});
	});

	describe('missing Origin header', () => {
		it('rejects when no upgrade hook is configured', () => {
			const ctx = { ...baseCtx, allowedOrigins: 'same-origin', hasUpgradeHook: false };
			expect(isOriginAllowed(undefined, { host: 'example.com' }, ctx)).toBe(false);
			expect(isOriginAllowed('', { host: 'example.com' }, ctx)).toBe(false);
		});

		it('accepts when an upgrade hook is configured', () => {
			const ctx = { ...baseCtx, allowedOrigins: 'same-origin', hasUpgradeHook: true };
			expect(isOriginAllowed(undefined, { host: 'example.com' }, ctx)).toBe(true);
		});
	});

	describe('same-origin policy', () => {
		it('accepts a matching origin (http)', () => {
			const ctx = { ...baseCtx, allowedOrigins: 'same-origin', isTls: false };
			expect(isOriginAllowed('http://example.com', { host: 'example.com' }, ctx)).toBe(true);
		});

		it('accepts a matching origin (https)', () => {
			const ctx = { ...baseCtx, allowedOrigins: 'same-origin', isTls: true };
			expect(isOriginAllowed('https://example.com', { host: 'example.com' }, ctx)).toBe(true);
		});

		it('rejects a different host', () => {
			const ctx = { ...baseCtx, allowedOrigins: 'same-origin', isTls: true };
			expect(isOriginAllowed('https://evil.com', { host: 'example.com' }, ctx)).toBe(false);
		});

		it('rejects a different scheme', () => {
			const ctx = { ...baseCtx, allowedOrigins: 'same-origin', isTls: true };
			expect(isOriginAllowed('http://example.com', { host: 'example.com' }, ctx)).toBe(false);
		});

		it('strips the default https port from the host', () => {
			const ctx = { ...baseCtx, allowedOrigins: 'same-origin', isTls: true };
			expect(isOriginAllowed('https://example.com', { host: 'example.com:443' }, ctx)).toBe(true);
		});

		it('strips the default http port from the host', () => {
			const ctx = { ...baseCtx, allowedOrigins: 'same-origin', isTls: false };
			expect(isOriginAllowed('http://example.com', { host: 'example.com:80' }, ctx)).toBe(true);
		});

		it('keeps a non-default port intact', () => {
			const ctx = { ...baseCtx, allowedOrigins: 'same-origin', isTls: false };
			expect(isOriginAllowed('http://example.com:3000', { host: 'example.com:3000' }, ctx)).toBe(true);
			expect(isOriginAllowed('http://example.com:3000', { host: 'example.com:4000' }, ctx)).toBe(false);
		});

		it('rejects when the request has no Host header', () => {
			const ctx = { ...baseCtx, allowedOrigins: 'same-origin', isTls: true };
			expect(isOriginAllowed('https://example.com', {}, ctx)).toBe(false);
		});

		it('rejects a malformed Origin (URL parse throws)', () => {
			const ctx = { ...baseCtx, allowedOrigins: 'same-origin', isTls: true };
			expect(isOriginAllowed('not a url', { host: 'example.com' }, ctx)).toBe(false);
		});

		describe('proxy header overrides', () => {
			it('uses HOST_HEADER override when set', () => {
				const ctx = {
					...baseCtx,
					allowedOrigins: 'same-origin',
					hostHeader: 'x-forwarded-host',
					isTls: true
				};
				const headers = { host: 'internal:8080', 'x-forwarded-host': 'public.example.com' };
				expect(isOriginAllowed('https://public.example.com', headers, ctx)).toBe(true);
				expect(isOriginAllowed('https://internal', headers, ctx)).toBe(false);
			});

			it('uses PROTOCOL_HEADER override when set', () => {
				const ctx = {
					...baseCtx,
					allowedOrigins: 'same-origin',
					protocolHeader: 'x-forwarded-proto',
					isTls: false
				};
				const headers = { host: 'example.com', 'x-forwarded-proto': 'https' };
				expect(isOriginAllowed('https://example.com', headers, ctx)).toBe(true);
				expect(isOriginAllowed('http://example.com', headers, ctx)).toBe(false);
			});

			it('uses PORT_HEADER override when set', () => {
				const ctx = {
					...baseCtx,
					allowedOrigins: 'same-origin',
					portHeader: 'x-forwarded-port',
					isTls: false
				};
				const headers = { host: 'example.com', 'x-forwarded-port': '3000' };
				expect(isOriginAllowed('http://example.com:3000', headers, ctx)).toBe(true);
				expect(isOriginAllowed('http://example.com', headers, ctx)).toBe(false);
			});

			it.each(['3000:80', '3000:443', '80/path', '80?', '80#', '+80', '8e1', ' 80', '80 '])('refuses a non-digit PORT_HEADER: %s', (port) => {
				for (const isTls of [false, true]) {
					const ctx = { ...baseCtx, allowedOrigins: 'same-origin', portHeader: 'x-forwarded-port', isTls };
					const headers = { host: 'example.com', 'x-forwarded-port': port };
					expect(isOriginAllowed(`${isTls ? 'https' : 'http'}://example.com:3000`, headers, ctx)).toBe(false);
				}
			});

			it.each([['0443', ''], ['08443', ':8443'], ['00065535', ':65535']])('compares proxy port %s as decimal', (port, suffix) => {
				const ctx = { ...baseCtx, allowedOrigins: 'same-origin', isTls: true, portHeader: 'x-port' };
				const headers = { host: 'example.com:3000', 'x-port': port };
				expect(isOriginAllowed('https://example.com' + suffix, headers, ctx)).toBe(true);
				expect(isOriginAllowed('https://example.com:3000', headers, ctx)).toBe(false);
				expect(originFromHeaders(headers, { isTls: true, hostHeader: '', protocolHeader: '', portHeader: 'x-port' })).toBe('https://example.com:' + Number(port));
			});

			it('merges PORT_HEADER into the host as the request origin does', () => {
				// With PORT_HEADER set, the Origin check and the origin the request
				// URL is built on merge the port alike, the Host header's own empty
				// port included.
				const ctx = {
					...baseCtx,
					allowedOrigins: 'same-origin',
					portHeader: 'x-forwarded-port',
					isTls: true
				};
				for (const host of ['example.com', 'example.com:', 'example.com:3000']) {
					const headers = { host, 'x-forwarded-port': '8443' };
					const origin = originFromHeaders(headers, { isTls: true, protocolHeader: '', hostHeader: '', portHeader: 'x-forwarded-port' });
					expect(origin, host).toBe('https://example.com:8443');
					expect(isOriginAllowed(origin, headers, ctx), host).toBe(true);
				}
			});

			it('refuses a Host that is not an authority, however the port merge would tidy it', () => {
				const ctx = {
					...baseCtx,
					allowedOrigins: 'same-origin',
					portHeader: 'x-forwarded-port',
					isTls: true
				};
				// The merge and the default-port strip turn `a:80:` into `a:80`, and
				// `a:443:` over plain http into `a:443`.
				expect(isOriginAllowed('https://a:80', { host: 'a:80:', 'x-forwarded-port': '443' }, ctx)).toBe(false);
				expect(isOriginAllowed('http://a:443', { host: 'a:443:', 'x-forwarded-port': '80' }, { ...ctx, isTls: false })).toBe(false);
				expect(isOriginAllowed('https://a', { host: 'a:', 'x-forwarded-port': '443' }, ctx), 'an empty port is an authority').toBe(true);
			});

			it('falls back to is_tls default when PROTOCOL_HEADER is set but unset', () => {
				const ctx = {
					...baseCtx,
					allowedOrigins: 'same-origin',
					protocolHeader: 'x-forwarded-proto',
					isTls: true
				};
				// Header configured but missing -> use isTls default (https)
				expect(isOriginAllowed('https://example.com', { host: 'example.com' }, ctx)).toBe(true);
				expect(isOriginAllowed('http://example.com', { host: 'example.com' }, ctx)).toBe(false);
			});
		});

		describe('pinned ORIGIN env (pinnedOrigin)', () => {
			const pinnedCtx = { ...baseCtx, allowedOrigins: 'same-origin', pinnedOrigin: 'https://example.com' };

			it('accepts an exact match against the pin, whatever the Host header says', () => {
				expect(isOriginAllowed('https://example.com', { host: 'evil.example' }, pinnedCtx)).toBe(true);
			});

			it('rejects a host-spoofed Origin/Host pair that matches only each other', () => {
				// The bypass: both headers attacker-controlled, neither
				// related to the pinned ORIGIN env the startup guard certified.
				expect(isOriginAllowed('http://evil.example', { host: 'evil.example' }, pinnedCtx)).toBe(false);
			});

			it('rejects a scheme mismatch against the pin', () => {
				expect(isOriginAllowed('http://example.com', { host: 'example.com' }, pinnedCtx)).toBe(false);
			});

			it('matches a pin carrying a non-default port exactly', () => {
				const ctx = { ...baseCtx, allowedOrigins: 'same-origin', pinnedOrigin: 'https://example.com:8443' };
				expect(isOriginAllowed('https://example.com:8443', { host: 'evil.example' }, ctx)).toBe(true);
				expect(isOriginAllowed('https://example.com', { host: 'example.com:8443' }, ctx)).toBe(false);
			});

			it('never consults the Host header when pinned (absent Host still matches)', () => {
				expect(isOriginAllowed('https://example.com', {}, pinnedCtx)).toBe(true);
			});

			it('rejects a malformed pin instead of throwing', () => {
				const ctx = { ...baseCtx, allowedOrigins: 'same-origin', pinnedOrigin: 'not a url' };
				expect(isOriginAllowed('https://example.com', { host: 'example.com' }, ctx)).toBe(false);
			});
		});

		describe('default-port stripping is anchored to the end of the host', () => {
			it('does not eat the :80 inside :8080', () => {
				const ctx = { ...baseCtx, allowedOrigins: 'same-origin', isTls: false };
				expect(isOriginAllowed('http://example.com:8080', { host: 'example.com:8080' }, ctx)).toBe(true);
				expect(isOriginAllowed('http://example.com', { host: 'example.com:8080' }, ctx)).toBe(false);
			});

			it('does not eat the :80 inside :8000', () => {
				const ctx = { ...baseCtx, allowedOrigins: 'same-origin', isTls: false };
				expect(isOriginAllowed('http://example.com:8000', { host: 'example.com:8000' }, ctx)).toBe(true);
				expect(isOriginAllowed('http://example.com', { host: 'example.com:8000' }, ctx)).toBe(false);
			});

			it('does not eat the :443 inside :4433 (https)', () => {
				const ctx = { ...baseCtx, allowedOrigins: 'same-origin', isTls: true };
				expect(isOriginAllowed('https://example.com:4433', { host: 'example.com:4433' }, ctx)).toBe(true);
				expect(isOriginAllowed('https://example.com', { host: 'example.com:4433' }, ctx)).toBe(false);
			});

			it('preserves default-port prefixes inside an IPv6 address', () => {
				for (const [scheme, host] of [['http', '[2001:80::1]'], ['https', '[2001:443::1]']]) {
					const ctx = { ...baseCtx, allowedOrigins: 'same-origin', isTls: scheme === 'https' };
					expect(isOriginAllowed(`${scheme}://${host}`, { host }, ctx)).toBe(true);
				}
			});

			it('still strips an exact trailing default port', () => {
				const httpCtx = { ...baseCtx, allowedOrigins: 'same-origin', isTls: false };
				const httpsCtx = { ...baseCtx, allowedOrigins: 'same-origin', isTls: true };
				expect(isOriginAllowed('http://example.com', { host: 'example.com:80' }, httpCtx)).toBe(true);
				expect(isOriginAllowed('https://example.com', { host: 'example.com:443' }, httpsCtx)).toBe(true);
			});
		});
	});

	describe('array allowlist', () => {
		it('accepts a member', () => {
			const ctx = {
				...baseCtx,
				allowedOrigins: ['https://app.example.com', 'https://admin.example.com']
			};
			expect(isOriginAllowed('https://app.example.com', { host: 'api.example.com' }, ctx)).toBe(true);
			expect(isOriginAllowed('https://admin.example.com', { host: 'api.example.com' }, ctx)).toBe(true);
		});

		it('rejects a non-member', () => {
			const ctx = { ...baseCtx, allowedOrigins: ['https://app.example.com'] };
			expect(isOriginAllowed('https://other.com', { host: 'api.example.com' }, ctx)).toBe(false);
		});

		it('rejects when the array is empty', () => {
			const ctx = { ...baseCtx, allowedOrigins: [] };
			expect(isOriginAllowed('https://anything.com', { host: 'api' }, ctx)).toBe(false);
		});

		it('does exact string match (no normalization)', () => {
			const ctx = { ...baseCtx, allowedOrigins: ['https://example.com'] };
			expect(isOriginAllowed('https://example.com', { host: 'api' }, ctx)).toBe(true);
			expect(isOriginAllowed('https://example.com/', { host: 'api' }, ctx)).toBe(false);
			expect(isOriginAllowed('https://example.com:443', { host: 'api' }, ctx)).toBe(false);
		});
	});

	describe('unknown allowedOrigins value', () => {
		it('rejects everything when allowedOrigins is an unrecognized string', () => {
			const ctx = { ...baseCtx, allowedOrigins: 'whatever' };
			expect(isOriginAllowed('https://example.com', { host: 'example.com' }, ctx)).toBe(false);
		});
	});
});

// - createPollCounter --------------------------------------------------------

describe('createPollCounter', () => {
	const W = 1000;

	it('reads zero before any poll', () => {
		const c = createPollCounter(W);
		expect(c.depth(0)).toBe(0);
		expect(c.depth(123456)).toBe(0);
	});

	it('counts polls within the current window', () => {
		const c = createPollCounter(W);
		for (let i = 0; i < 5; i++) c.record(100 + i);
		expect(c.depth(500)).toBe(5);
	});

	it('fades the previous window across a roll', () => {
		const c = createPollCounter(W);
		for (let i = 0; i < 10; i++) c.record(i);
		// The first poll of the next window rolls; the old bucket fades in.
		c.record(W);
		expect(c.depth(W)).toBe(11);
		expect(c.depth(W + W / 2)).toBe(1 + 5);
		expect(c.depth(2 * W - 1)).toBe(1);
	});

	it('decays a stale window to zero when polling stops', () => {
		// The sampler keeps reading after the last poll: the unrolled window
		// must fade out rather than freeze at its final count.
		const c = createPollCounter(W);
		for (let i = 0; i < 30; i++) c.record(i);
		expect(c.depth(500)).toBe(30);
		expect(c.depth(W + W / 2)).toBe(15);
		expect(c.depth(2 * W)).toBe(0);
		expect(c.depth(10 * W)).toBe(0);
	});

	it('drops a fully stale previous window on roll', () => {
		const c = createPollCounter(W);
		c.record(0);
		// More than two windows later: the old count must not fade back in.
		c.record(2.5 * W);
		expect(c.depth(2.5 * W)).toBe(1);
	});
});

// - containMetricInstrument --------------------------------------------------

describe('containMetricInstrument', () => {
	it('passes null and undefined through as undefined', () => {
		expect(containMetricInstrument(null)).toBeUndefined();
		expect(containMetricInstrument(undefined)).toBeUndefined();
	});

	it('proxies the instrument methods with their arguments', () => {
		const calls = [];
		const wrapped = containMetricInstrument({
			inc(labels) { calls.push(['inc', labels]); },
			set(value) { calls.push(['set', value]); }
		});
		wrapped.inc({ reason: 'siege' });
		wrapped.set(2);
		expect(calls).toEqual([['inc', { reason: 'siege' }], ['set', 2]]);
	});

	it('only exposes the methods the instrument has', () => {
		const wrapped = containMetricInstrument({ inc() {} });
		expect(typeof wrapped.inc).toBe('function');
		expect(wrapped.set).toBeUndefined();
	});

	it('contains a throwing emit and warns exactly once', () => {
		const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
		try {
			const wrapped = containMetricInstrument({
				inc() { throw new Error('registry boom'); }
			});
			expect(() => wrapped.inc({ reason: 'siege' })).not.toThrow();
			expect(() => wrapped.inc({ reason: 'siege' })).not.toThrow();
			expect(errSpy).toHaveBeenCalledTimes(1);
		} finally {
			errSpy.mockRestore();
		}
	});
});

// - createUpgradeAdmission ---------------------------------------------------

describe('createUpgradeAdmission', () => {
	describe('disabled (defaults)', () => {
		it('admits unconditionally and runs synchronously', () => {
			const a = createUpgradeAdmission();
			expect(a.tryAcquire()).toBe(true);
			expect(a.tryAcquire()).toBe(true);
			expect(a.inFlight).toBe(2);
			let ran = 0;
			expect(a.admit(() => { ran++; })).toBe(true);
			expect(ran).toBe(1);
			a.release();
			a.release();
			expect(a.inFlight).toBe(0);
		});

		it('treats undefined opts identically to {}', () => {
			const a = createUpgradeAdmission();
			const b = createUpgradeAdmission({});
			expect(a.tryAcquire()).toBe(true);
			expect(b.tryAcquire()).toBe(true);
		});
	});

	describe('maxConcurrent', () => {
		it('ends a single rejection episode when a cursor releases its shared slot', () => {
			const a = createUpgradeAdmission({ maxConcurrent: 2, cursorLane: { fraction: 0.5 } });
			const snapshots = [];
			a.setFlightObserver((...values) => snapshots.push(values));
			expect(a.tryAcquireCursor()).toBe(true);
			expect(a.tryAcquire()).toBe(true);
			for (let i = 0; i < 10; i++) {
				expect(a.tryAcquire()).toBe(false);
				a.noteCapacityRejection();
			}
			a.releaseCursorInFlight();
			a.release();
			expect(snapshots).toEqual([
				[0, false, 0], [1, false, 0], [2, false, 0], [2, true, 0],
				[1, false, 1], [0, false, 1]
			]);
		});

		it('rejects once inFlight reaches the cap', () => {
			const a = createUpgradeAdmission({ maxConcurrent: 2 });
			expect(a.tryAcquire()).toBe(true);
			expect(a.tryAcquire()).toBe(true);
			expect(a.tryAcquire()).toBe(false);
			expect(a.inFlight).toBe(2);
		});

		it('accepts again after release()', () => {
			const a = createUpgradeAdmission({ maxConcurrent: 1 });
			expect(a.tryAcquire()).toBe(true);
			expect(a.tryAcquire()).toBe(false);
			a.release();
			expect(a.tryAcquire()).toBe(true);
		});

		it('does not double-count a rejected attempt', () => {
			const a = createUpgradeAdmission({ maxConcurrent: 1 });
			a.tryAcquire();
			expect(a.tryAcquire()).toBe(false);
			expect(a.inFlight).toBe(1);
		});
	});

	describe('maxConnections', () => {
		it('holds a finite permit until releaseConnection()', () => {
			const a = createUpgradeAdmission({ maxConnections: 2 });
			expect(a.maxConnections).toBe(2);
			expect(a.connectionHeadroom).toBe(2);
			expect(a.tryAcquireConnection()).toBe(true);
			expect(a.tryAcquireConnection()).toBe(true);
			expect(a.tryAcquireConnection()).toBe(false);
			expect(a.connectionPermits).toBe(2);
			expect(a.connectionHeadroom).toBe(0);
			expect(a.hasCapacity()).toBe(false);
			a.releaseConnection();
			expect(a.connectionPermits).toBe(1);
			expect(a.connectionHeadroom).toBe(1);
			expect(a.hasCapacity()).toBe(true);
		});

		it('is an allocation-free no-op when disabled', () => {
			const a = createUpgradeAdmission();
			expect(a.tryAcquireConnection()).toBe(true);
			expect(a.connectionPermits).toBe(0);
			expect(a.connectionHeadroom).toBeNull();
			a.releaseConnection();
			expect(a.connectionPermits).toBe(0);
		});

		it('does not change maxConcurrent handshake semantics', () => {
			const a = createUpgradeAdmission({ maxConcurrent: 1 });
			expect(a.tryAcquire()).toBe(true);
			a.release();
			expect(a.tryAcquire()).toBe(true);
			a.release();
			expect(a.tryAcquireConnection()).toBe(true);
			expect(a.connectionPermits).toBe(0);
		});

		it.each([-1, 1.5, Number.POSITIVE_INFINITY, '2', null])(
			'rejects invalid finite-cap value %p',
			(value) => {
				expect(() => createUpgradeAdmission({ maxConnections: value })).toThrow(
					'upgradeAdmission.maxConnections must be a non-negative safe integer'
				);
			}
		);

		it('rejects an unmatched release instead of underflowing the counter', () => {
			const a = createUpgradeAdmission({ maxConnections: 1 });
			expect(() => a.releaseConnection()).toThrow('released without an acquisition');
			expect(a.connectionPermits).toBe(0);
		});
	});

	describe('perTickBudget', () => {
		it('runs up to budget synchronously and defers the rest', () => {
			const a = createUpgradeAdmission({ perTickBudget: 2 });
			const order = [];
			expect(a.admit(() => order.push(1))).toBe(true);
			expect(a.admit(() => order.push(2))).toBe(true);
			expect(a.admit(() => order.push(3))).toBe(false);
			expect(a.admit(() => order.push(4))).toBe(false);
			// First two ran synchronously; rest are queued.
			expect(order).toEqual([1, 2]);
		});

		it('drains the deferred queue on the next setImmediate tick', async () => {
			const a = createUpgradeAdmission({ perTickBudget: 2 });
			const order = [];
			for (let i = 1; i <= 5; i++) a.admit(() => order.push(i));
			expect(order).toEqual([1, 2]);
			await new Promise(r => setImmediate(r));
			// Second tick drains 2 more.
			expect(order).toEqual([1, 2, 3, 4]);
			await new Promise(r => setImmediate(r));
			// Third tick drains the last one.
			expect(order).toEqual([1, 2, 3, 4, 5]);
		});

		it('preserves submission order across drain ticks', async () => {
			const a = createUpgradeAdmission({ perTickBudget: 1 });
			const order = [];
			for (let i = 0; i < 6; i++) a.admit(() => order.push(i));
			expect(order).toEqual([0]);
			for (let i = 1; i < 6; i++) {
				await new Promise(r => setImmediate(r));
			}
			expect(order).toEqual([0, 1, 2, 3, 4, 5]);
		});

		it('isolates a thrown closure so others still drain', async () => {
			const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
			const a = createUpgradeAdmission({ perTickBudget: 1 });
			const order = [];
			a.admit(() => order.push('a'));
			a.admit(() => { throw new Error('boom'); });
			a.admit(() => order.push('c'));
			expect(order).toEqual(['a']);
			await new Promise(r => setImmediate(r));
			await new Promise(r => setImmediate(r));
			await new Promise(r => setImmediate(r));
			expect(order).toEqual(['a', 'c']);
			errSpy.mockRestore();
		});
	});

	describe('layers compose independently', () => {
		it('maxConcurrent does not affect admit() pacing', () => {
			const a = createUpgradeAdmission({ maxConcurrent: 1, perTickBudget: 0 });
			expect(a.tryAcquire()).toBe(true);
			let ran = 0;
			expect(a.admit(() => { ran++; })).toBe(true);
			expect(ran).toBe(1);
		});

		it('perTickBudget does not affect tryAcquire() counting', () => {
			const a = createUpgradeAdmission({ perTickBudget: 1 });
			expect(a.tryAcquire()).toBe(true);
			expect(a.tryAcquire()).toBe(true);
			expect(a.inFlight).toBe(2);
		});
	});

	describe('cursor lane', () => {
		it('disabled by default: no cursorLane option leaves the sub-budget at zero', () => {
			const a = createUpgradeAdmission({ maxConcurrent: 4 });
			expect(a.cursorMaxConcurrent).toBe(0);
			expect(a.cursorInFlight).toBe(0);
			// With the lane disabled the caller routes cursor upgrades through the
			// main tryAcquire() (the upgrade hook gates the cursor path behind
			// cursorMaxConcurrent > 0), and the main lane is untouched.
			expect(a.tryAcquire()).toBe(true);
			expect(a.tryAcquire()).toBe(true);
			expect(a.inFlight).toBe(2);
			expect(a.cursorInFlight).toBe(0);
		});

		it('reserves floor(maxConcurrent * 0.25) by default when cursorLane is set', () => {
			const a = createUpgradeAdmission({ maxConcurrent: 8, cursorLane: {} });
			expect(a.cursorMaxConcurrent).toBe(2);
		});

		it('honours a custom fraction', () => {
			const a = createUpgradeAdmission({ maxConcurrent: 10, cursorLane: { fraction: 0.5 } });
			expect(a.cursorMaxConcurrent).toBe(5);
		});

		it('floors a configured lane to at least one slot', () => {
			const a = createUpgradeAdmission({ maxConcurrent: 2, cursorLane: { fraction: 0.1 } });
			expect(a.cursorMaxConcurrent).toBe(1);
		});

		it('stays disabled when there is no main ceiling to carve from', () => {
			const a = createUpgradeAdmission({ cursorLane: { fraction: 0.5 } });
			expect(a.cursorMaxConcurrent).toBe(0);
		});

		it('admits a cursor upgrade while the sub-budget has room', () => {
			const a = createUpgradeAdmission({ maxConcurrent: 8, cursorLane: { fraction: 0.25 } });
			expect(a.tryAcquireCursor()).toBe(true);
			expect(a.tryAcquireCursor()).toBe(true);
			expect(a.cursorInFlight).toBe(2);
			expect(a.inFlight).toBe(2);
		});

		it('rejects a cursor upgrade once the sub-budget is full even though the main lane has room', () => {
			const a = createUpgradeAdmission({ maxConcurrent: 8, cursorLane: { fraction: 0.25 } });
			expect(a.tryAcquireCursor()).toBe(true);
			expect(a.tryAcquireCursor()).toBe(true);
			// Sub-budget (2) saturated; main lane (8) still has six free slots.
			expect(a.tryAcquireCursor()).toBe(false);
			expect(a.cursorInFlight).toBe(2);
			// The main lane is unaffected by the cursor sub-budget.
			expect(a.tryAcquire()).toBe(true);
			expect(a.inFlight).toBe(3);
		});

		it('rejects a cursor upgrade once the main lane is full even though the sub-budget has room', () => {
			const a = createUpgradeAdmission({ maxConcurrent: 2, cursorLane: { fraction: 0.5 } });
			// cursorMaxConcurrent is 1, but fill the main lane with main-lane
			// acquires first so the sub-budget still has room.
			expect(a.cursorMaxConcurrent).toBe(1);
			expect(a.tryAcquire()).toBe(true);
			expect(a.tryAcquire()).toBe(true);
			expect(a.inFlight).toBe(2);
			// Main lane full -> cursor acquire is refused before touching the
			// sub-budget, and the sub-budget counter does not move.
			expect(a.tryAcquireCursor()).toBe(false);
			expect(a.cursorInFlight).toBe(0);
		});

		it('releaseCursorInFlight decrements both counters and frees the sub-budget', () => {
			const a = createUpgradeAdmission({ maxConcurrent: 8, cursorLane: { fraction: 0.25 } });
			expect(a.tryAcquireCursor()).toBe(true);
			expect(a.tryAcquireCursor()).toBe(true);
			expect(a.tryAcquireCursor()).toBe(false);
			a.releaseCursorInFlight();
			expect(a.cursorInFlight).toBe(1);
			expect(a.inFlight).toBe(1);
			// A freed sub-budget slot admits the next cursor upgrade.
			expect(a.tryAcquireCursor()).toBe(true);
			expect(a.cursorInFlight).toBe(2);
			expect(a.inFlight).toBe(2);
		});

		it('keeps the two counters in step across a mixed acquire / release sequence', () => {
			const a = createUpgradeAdmission({ maxConcurrent: 6, cursorLane: { fraction: 0.5 } });
			// cursorMaxConcurrent is 3.
			expect(a.tryAcquire()).toBe(true);          // main: 1, cursor: 0
			expect(a.tryAcquireCursor()).toBe(true);    // main: 2, cursor: 1
			expect(a.tryAcquireCursor()).toBe(true);    // main: 3, cursor: 2
			expect(a.inFlight).toBe(3);
			expect(a.cursorInFlight).toBe(2);
			a.release();                                // main lane release: main 2, cursor 2
			expect(a.inFlight).toBe(2);
			expect(a.cursorInFlight).toBe(2);
			a.releaseCursorInFlight();                  // cursor release: main 1, cursor 1
			expect(a.inFlight).toBe(1);
			expect(a.cursorInFlight).toBe(1);
		});
	});
});

// - isCursorLaneUpgrade -----------------------------------------------------

describe('isCursorLaneUpgrade', () => {
	it('matches the lone cursor-lane token', () => {
		expect(isCursorLaneUpgrade(CURSOR_LANE_SUBPROTOCOL)).toBe(true);
	});

	it('matches the cursor-lane token in a comma-separated list', () => {
		expect(isCursorLaneUpgrade('foo, ' + CURSOR_LANE_SUBPROTOCOL + ', bar')).toBe(true);
	});

	it('trims surrounding whitespace around each offered token', () => {
		expect(isCursorLaneUpgrade('  ' + CURSOR_LANE_SUBPROTOCOL + '  ')).toBe(true);
	});

	it('does not match a different subprotocol', () => {
		expect(isCursorLaneUpgrade('some-other-protocol')).toBe(false);
	});

	it('does not match a token that merely contains the string', () => {
		expect(isCursorLaneUpgrade(CURSOR_LANE_SUBPROTOCOL + '-extended')).toBe(false);
	});

	it('returns false for an empty string', () => {
		expect(isCursorLaneUpgrade('')).toBe(false);
	});

	it('returns false for undefined or null', () => {
		expect(isCursorLaneUpgrade(undefined)).toBe(false);
		expect(isCursorLaneUpgrade(null)).toBe(false);
	});
});

// - computeTopPublishers ----------------------------------------------------

describe('computeTopPublishers', () => {
	const noLimits = { topicPublishRatePerSec: false, topicPublishBytesPerSec: false };

	it('returns empty arrays for an empty stats map', () => {
		const result = computeTopPublishers(new Map(), 1, noLimits);
		expect(result.topPublishers).toEqual([]);
		expect(result.overThreshold).toEqual([]);
	});

	it('computes per-second rates from the window counters', () => {
		const stats = new Map([['chat', { m: 10, b: 1000, d: 40 }]]);
		const result = computeTopPublishers(stats, 1, noLimits);
		expect(result.topPublishers).toEqual([
			{ topic: 'chat', messagesPerSec: 10, bytesPerSec: 1000, deliveriesPerSec: 40 }
		]);
	});

	it('reads a stats entry carrying no deliveries dimension as zero', () => {
		// The dimension is ADDITIVE: an entry written before it existed (or by
		// a lane that keeps no deliveries) still computes its two original
		// rates, and reports 0 rather than NaN for the third.
		const stats = new Map([['chat', { m: 10, b: 1000 }]]);
		const result = computeTopPublishers(stats, 1, noLimits);
		expect(result.topPublishers).toEqual([
			{ topic: 'chat', messagesPerSec: 10, bytesPerSec: 1000, deliveriesPerSec: 0 }
		]);
	});

	it('scales rates by sub-second intervals', () => {
		const stats = new Map([['chat', { m: 5, b: 500 }]]);
		const result = computeTopPublishers(stats, 0.5, noLimits);
		expect(result.topPublishers[0].messagesPerSec).toBe(10);
		expect(result.topPublishers[0].bytesPerSec).toBe(1000);
	});

	it('zero interval reports zero rates without dividing', () => {
		const stats = new Map([['chat', { m: 5, b: 500 }]]);
		const result = computeTopPublishers(stats, 0, noLimits);
		expect(result.topPublishers[0].messagesPerSec).toBe(0);
		expect(result.topPublishers[0].bytesPerSec).toBe(0);
	});

	it('sorts top publishers descending by message rate', () => {
		const stats = new Map([
			['low', { m: 1, b: 100 }],
			['high', { m: 100, b: 200 }],
			['mid', { m: 50, b: 300 }]
		]);
		const result = computeTopPublishers(stats, 1, noLimits);
		expect(result.topPublishers.map(p => p.topic)).toEqual(['high', 'mid', 'low']);
	});

	it('caps top publishers at 5 entries', () => {
		const stats = new Map();
		for (let i = 0; i < 10; i++) stats.set('t' + i, { m: i + 1, b: 100 });
		const result = computeTopPublishers(stats, 1, noLimits);
		expect(result.topPublishers).toHaveLength(5);
	});

	it('flags topics over the message-rate threshold', () => {
		const stats = new Map([
			['ok', { m: 50, b: 100 }],
			['hot', { m: 200, b: 100 }]
		]);
		const result = computeTopPublishers(stats, 1, {
			topicPublishRatePerSec: 100,
			topicPublishBytesPerSec: false
		});
		expect(result.overThreshold.map(e => e.topic)).toEqual(['hot']);
	});

	it('flags topics over the byte-rate threshold', () => {
		const stats = new Map([
			['ok', { m: 1, b: 1000 }],
			['fat', { m: 1, b: 1_000_000 }]
		]);
		const result = computeTopPublishers(stats, 1, {
			topicPublishRatePerSec: false,
			topicPublishBytesPerSec: 500_000
		});
		expect(result.overThreshold.map(e => e.topic)).toEqual(['fat']);
	});

	it('disables individual signals when set to false', () => {
		const stats = new Map([['hot', { m: 1_000_000, b: 1_000_000_000 }]]);
		const result = computeTopPublishers(stats, 1, {
			topicPublishRatePerSec: false,
			topicPublishBytesPerSec: false
		});
		expect(result.overThreshold).toEqual([]);
	});

	it('does not mutate the input stats map', () => {
		const stats = new Map([['chat', { m: 10, b: 1000 }]]);
		computeTopPublishers(stats, 1, noLimits);
		expect(stats.size).toBe(1);
		expect(stats.get('chat')).toEqual({ m: 10, b: 1000 });
	});
});

// - resolveRequestId -------------------------------------------------------

describe('resolveRequestId', () => {
	it('returns null for non-string inputs', () => {
		expect(resolveRequestId(undefined)).toBe(null);
		expect(resolveRequestId(null)).toBe(null);
		expect(resolveRequestId(42)).toBe(null);
		expect(resolveRequestId({})).toBe(null);
	});

	it('returns null for empty / whitespace-only strings', () => {
		expect(resolveRequestId('')).toBe(null);
		expect(resolveRequestId('   ')).toBe(null);
		expect(resolveRequestId('\t\n')).toBe(null);
	});

	it('rejects values longer than 128 chars (post-trim)', () => {
		expect(resolveRequestId('a'.repeat(128))).toBe('a'.repeat(128));
		expect(resolveRequestId('a'.repeat(129))).toBe(null);
		expect(resolveRequestId('  ' + 'a'.repeat(128) + '  ')).toBe('a'.repeat(128));
	});

	it('rejects values containing whitespace or control chars', () => {
		expect(resolveRequestId('valid-id-123')).toBe('valid-id-123');
		expect(resolveRequestId('has space')).toBe(null);
		expect(resolveRequestId('has\ttab')).toBe(null);
		expect(resolveRequestId('has\nnewline')).toBe(null);
		expect(resolveRequestId('has\x1bescape')).toBe(null);
		expect(resolveRequestId('has\x00null')).toBe(null);
	});

	it('rejects non-ASCII characters', () => {
		expect(resolveRequestId('cafe-é')).toBe(null);
		expect(resolveRequestId('emoji-\u{1F600}')).toBe(null);
	});

	it('accepts UUID v4 shape', () => {
		const uuid = '550e8400-e29b-41d4-a716-446655440000';
		expect(resolveRequestId(uuid)).toBe(uuid);
	});

	it('accepts vendor trace id formats', () => {
		expect(resolveRequestId('00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01')).toBe(
			'00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01'
		);
		expect(resolveRequestId('req_abc123XYZ')).toBe('req_abc123XYZ');
	});

	it('trims surrounding whitespace before validating length', () => {
		expect(resolveRequestId('  abc  ')).toBe('abc');
	});
});

// - createChaosState -------------------------------------------------------

describe('createChaosState', () => {
	it('starts inactive', () => {
		const c = createChaosState();
		expect(c.scenario).toBe(null);
		expect(c.dropRate).toBe(0);
		expect(c.delayMs).toBe(0);
		expect(c.shouldDropOutbound()).toBe(false);
		expect(c.getDelayMs()).toBe(0);
	});

	it('drop-outbound: respects dropRate via the injected RNG', () => {
		// Sequence of fixed RNG values so the test is deterministic.
		const sequence = [0.0, 0.05, 0.5, 0.99];
		let idx = 0;
		const c = createChaosState({ random: () => sequence[idx++ % sequence.length] });
		c.set({ scenario: 'drop-outbound', dropRate: 0.1 });
		// rng=0.0 < 0.1 -> drop
		expect(c.shouldDropOutbound()).toBe(true);
		// rng=0.05 < 0.1 -> drop
		expect(c.shouldDropOutbound()).toBe(true);
		// rng=0.5 not < 0.1 -> keep
		expect(c.shouldDropOutbound()).toBe(false);
		// rng=0.99 not < 0.1 -> keep
		expect(c.shouldDropOutbound()).toBe(false);
	});

	it('drop-outbound with rate 0 never drops, with rate 1 always drops', () => {
		const c = createChaosState({ random: () => 0.5 });
		c.set({ scenario: 'drop-outbound', dropRate: 0 });
		for (let i = 0; i < 5; i++) expect(c.shouldDropOutbound()).toBe(false);
		c.set({ scenario: 'drop-outbound', dropRate: 1 });
		for (let i = 0; i < 5; i++) expect(c.shouldDropOutbound()).toBe(true);
	});

	it('rejects an out-of-range dropRate', () => {
		const c = createChaosState();
		expect(() => c.set({ scenario: 'drop-outbound', dropRate: -0.1 })).toThrow();
		expect(() => c.set({ scenario: 'drop-outbound', dropRate: 1.1 })).toThrow();
		expect(() => c.set({ scenario: 'drop-outbound', dropRate: NaN })).toThrow();
	});

	it('slow-drain: returns the configured delay', () => {
		const c = createChaosState();
		c.set({ scenario: 'slow-drain', delayMs: 50 });
		expect(c.getDelayMs()).toBe(50);
		expect(c.shouldDropOutbound()).toBe(false);
	});

	it('rejects a negative or non-finite delayMs', () => {
		const c = createChaosState();
		expect(() => c.set({ scenario: 'slow-drain', delayMs: -1 })).toThrow();
		expect(() => c.set({ scenario: 'slow-drain', delayMs: Infinity })).toThrow();
	});

	it('rejects an unknown scenario name', () => {
		const c = createChaosState();
		expect(() => c.set({ scenario: 'mystery' })).toThrow(/unknown scenario/);
	});

	it('reset() clears any active scenario', () => {
		const c = createChaosState();
		c.set({ scenario: 'drop-outbound', dropRate: 1 });
		expect(c.shouldDropOutbound()).toBe(true);
		c.reset();
		expect(c.scenario).toBe(null);
		expect(c.shouldDropOutbound()).toBe(false);
	});

	it('set(null) is equivalent to reset()', () => {
		const c = createChaosState();
		c.set({ scenario: 'slow-drain', delayMs: 25 });
		c.set(null);
		expect(c.scenario).toBe(null);
		expect(c.getDelayMs()).toBe(0);
	});

	it('switching scenarios clears the prior scenario fields', () => {
		const c = createChaosState({ random: () => 0 });
		c.set({ scenario: 'slow-drain', delayMs: 100 });
		c.set({ scenario: 'drop-outbound', dropRate: 1 });
		expect(c.getDelayMs()).toBe(0);
		expect(c.shouldDropOutbound()).toBe(true);
	});

	it('ipc-reorder activates and exposes maxJitterMs', () => {
		const c = createChaosState({ random: () => 0.5 });
		c.set({ scenario: 'ipc-reorder', maxJitterMs: 100 });
		expect(c.scenario).toBe('ipc-reorder');
		expect(c.maxJitterMs).toBe(100);
		// 0.5 random * 100ms window = 50ms
		expect(c.getDelayMs()).toBe(50);
	});

	it('ipc-reorder returns a different delay each call (per-frame jitter)', () => {
		const sequence = [0.1, 0.5, 0.9];
		let i = 0;
		const c = createChaosState({ random: () => sequence[i++ % sequence.length] });
		c.set({ scenario: 'ipc-reorder', maxJitterMs: 100 });
		expect(c.getDelayMs()).toBe(10);
		expect(c.getDelayMs()).toBe(50);
		expect(c.getDelayMs()).toBe(90);
	});

	it('ipc-reorder rejects negative / non-finite / over-cap maxJitterMs', () => {
		const c = createChaosState();
		expect(() => c.set({ scenario: 'ipc-reorder', maxJitterMs: -1 }))
			.toThrow('non-negative finite number');
		expect(() => c.set({ scenario: 'ipc-reorder', maxJitterMs: Infinity }))
			.toThrow('non-negative finite number');
		expect(() => c.set({ scenario: 'ipc-reorder', maxJitterMs: 60_001 }))
			.toThrow('<= 60000');
	});

	it('reset() clears ipc-reorder state', () => {
		const c = createChaosState({ random: () => 0.5 });
		c.set({ scenario: 'ipc-reorder', maxJitterMs: 100 });
		c.reset();
		expect(c.scenario).toBe(null);
		expect(c.maxJitterMs).toBe(0);
		expect(c.getDelayMs()).toBe(0);
	});
});

// - wrapBatchEnvelope ------------------------------------------------------

describe('wrapBatchEnvelopes', () => {
	it.each([null, 'room:\u20ac'])('includes separators and UTF-8 header bytes at the exact limit for %s', (topic) => {
		const encode = (size) => JSON.stringify({ topic: 'room:\u20ac', event: 'step', data: 'x'.repeat(size) });
		const wrap = (values) => wrapBatchEnvelopes(values, topic, 'step');
		const limit = 1_048_576;
		const room = limit - Buffer.byteLength(wrap([encode(0), encode(0)])[0]);
		const exact = wrap([encode(0), encode(room)]);
		expect(exact).toHaveLength(1);
		expect(Buffer.byteLength(exact[0])).toBe(limit);
		const split = wrap([encode(0), encode(room + 1)]);
		expect(split).toHaveLength(2);
		expect(split.map((f) => JSON.parse(f).events[0].data.length)).toEqual([0, room + 1]);

		// When only the wrapper overflows, send the complete standalone
		// envelope between the preceding and following batches.
		const full = encode(limit - Buffer.byteLength(encode(0)));
		const frames = wrap([encode(1), full, encode(2)]);
		expect(frames).toHaveLength(3);
		expect(frames[1] === full).toBe(true);
		expect(frames.every((f) => Buffer.byteLength(f) <= limit)).toBe(true);
		expect([frames[0], frames[2]].map((f) => JSON.parse(f).events[0].data.length)).toEqual([1, 2]);
	});
});

describe('wrapBatchEnvelope', () => {
	it('produces a {type:"batch",events:[]} frame for an empty list', () => {
		expect(wrapBatchEnvelope([])).toBe('{"type":"batch","events":[]}');
	});

	it('wraps a single event envelope', () => {
		const env = '{"topic":"feed","event":"tick","data":1}';
		const out = wrapBatchEnvelope([env]);
		expect(JSON.parse(out)).toEqual({
			type: 'batch',
			events: [{ topic: 'feed', event: 'tick', data: 1 }]
		});
	});

	it('joins multiple envelopes in submitted order', () => {
		const a = '{"topic":"a","event":"x","data":1}';
		const b = '{"topic":"b","event":"y","data":2}';
		const c = '{"topic":"c","event":"z","data":3}';
		const out = wrapBatchEnvelope([a, b, c]);
		const parsed = JSON.parse(out);
		expect(parsed.type).toBe('batch');
		expect(parsed.events).toHaveLength(3);
		expect(parsed.events[0].topic).toBe('a');
		expect(parsed.events[1].topic).toBe('b');
		expect(parsed.events[2].topic).toBe('c');
	});

	it('preserves seq fields produced by completeEnvelope', () => {
		const env = completeEnvelope('{"topic":"feed","event":"tick","data":', { i: 0 }, 7);
		const out = wrapBatchEnvelope([env]);
		const parsed = JSON.parse(out);
		expect(parsed.events[0].seq).toBe(7);
	});

	it('emits the same byte sequence regardless of how built', () => {
		// Verifies that a batch frame composed by hand from JSON matches
		// the wrap output: simple structural equality rather than a
		// fingerprint to avoid coupling to whitespace.
		const env = '{"topic":"x","event":"y","data":null}';
		const wrapped = wrapBatchEnvelope([env, env]);
		expect(wrapped).toBe(
			'{"type":"batch","events":[{"topic":"x","event":"y","data":null},{"topic":"x","event":"y","data":null}]}'
		);
	});
});

// - collapseByCoalesceKey --------------------------------------------------

describe('collapseByCoalesceKey', () => {
	it('returns the input unchanged when no event carries a coalesceKey', () => {
		const input = [
			{ topic: 'a', event: 'x', data: 1 },
			{ topic: 'b', event: 'y', data: 2 }
		];
		expect(collapseByCoalesceKey(input)).toBe(input);
	});

	it('collapses same-key events to the latest value', () => {
		const out = collapseByCoalesceKey([
			{ topic: 't', event: 'move', data: 1, coalesceKey: 'k' },
			{ topic: 't', event: 'move', data: 2, coalesceKey: 'k' },
			{ topic: 't', event: 'move', data: 3, coalesceKey: 'k' }
		]);
		expect(out).toHaveLength(1);
		expect(out[0].data).toBe(3);
	});

	it('preserves submitted order at the latest occurrence position', () => {
		const out = collapseByCoalesceKey([
			{ topic: 't', event: 'a', data: 1, coalesceKey: 'k1' },
			{ topic: 't', event: 'b', data: 2, coalesceKey: 'k2' },
			{ topic: 't', event: 'c', data: 3, coalesceKey: 'k1' },
			{ topic: 't', event: 'd', data: 4, coalesceKey: 'k2' }
		]);
		// k1's latest is at index 2, k2's latest is at index 3.
		// Output order: [k1@2, k2@3] (the dropped earlier slots vanish,
		// remaining entries keep their relative order).
		expect(out).toHaveLength(2);
		expect(out[0].data).toBe(3);
		expect(out[1].data).toBe(4);
	});

	it('passes through events without a coalesceKey unchanged', () => {
		const out = collapseByCoalesceKey([
			{ topic: 't', event: 'plain', data: 1 },
			{ topic: 't', event: 'cursor', data: 2, coalesceKey: 'c' },
			{ topic: 't', event: 'plain', data: 3 },
			{ topic: 't', event: 'cursor', data: 4, coalesceKey: 'c' }
		]);
		// Plain events keep their original positions; cursor entries
		// collapse to the latest one at index 3.
		expect(out).toHaveLength(3);
		expect(out[0].data).toBe(1);
		expect(out[1].data).toBe(3);
		expect(out[2].data).toBe(4);
	});

	it('treats different keys as independent dedup buckets', () => {
		const out = collapseByCoalesceKey([
			{ topic: 't', event: 'move', data: 1, coalesceKey: 'a' },
			{ topic: 't', event: 'move', data: 2, coalesceKey: 'b' },
			{ topic: 't', event: 'move', data: 3, coalesceKey: 'a' }
		]);
		expect(out).toHaveLength(2);
		expect(out.map(e => e.data)).toEqual([2, 3]);
	});

	it('returns an empty array for empty input', () => {
		expect(collapseByCoalesceKey([])).toEqual([]);
	});

	it('does not mutate the input array', () => {
		const input = [
			{ topic: 't', event: 'm', data: 1, coalesceKey: 'k' },
			{ topic: 't', event: 'm', data: 2, coalesceKey: 'k' }
		];
		const before = [...input];
		collapseByCoalesceKey(input);
		expect(input).toEqual(before);
	});
});

// - Public re-export surface from `./testing` ------------------------------
// Locks the curated set of helpers and slot constants so a refactor that
// silently drops one breaks here instead of in a downstream package.

describe('public re-exports from svelte-adapter-uws/testing', () => {
	it('re-exports the curated wire-protocol helpers, behavior helpers, and userData slots', async () => {
		const testing = await import('../src/testing.js');
		const utils = await import('../src/runtime/utils.js');
		const expected = [
			// Wire-protocol helpers
			'esc',
			'completeEnvelope',
			'wrapBatchEnvelope',
			'isValidWireTopic',
			'createScopedTopic',
			// Behavior helpers
			'collapseByCoalesceKey',
			'resolveRequestId',
			'createChaosState',
			// userData slot constants
			'WS_SUBSCRIPTIONS',
			'WS_COALESCED',
			'WS_SESSION_ID',
			'WS_PENDING_REQUESTS',
			'WS_STATS',
			'WS_PLATFORM',
			'WS_CAPS',
			'WS_REQUEST_ID_KEY'
		];
		for (const name of expected) {
			expect(testing[name], `testing.${name} missing`).toBeDefined();
			expect(testing[name], `testing.${name} drifted from utils.${name}`).toBe(utils[name]);
		}
	});

	it('does not expose production-internal helpers via ./testing', async () => {
		const testing = await import('../src/testing.js');
		// Sanity check that we are NOT promoting the production-internal
		// surface inadvertently. If one of these starts being legitimately
		// useful in tests, move it to the curated list above with intent.
		const internal = [
			'mimeLookup',
			'splitCookiesString',
			'parse_as_bytes',
			'parse_origin',
			'writeChunkWithBackpressure',
			'drainCoalesced',
			'nextTopicSeq',
			'computePressureReason',
			'computeTopPublishers',
			'createUpgradeAdmission',
			'createPosture',
			'applyCapacityReason',
			'isOriginAllowed'
		];
		for (const name of internal) {
			expect(testing[name], `testing.${name} should NOT be re-exported`).toBeUndefined();
		}
	});
});

// - assert / devAssert ----------------------------------------------------

describe('assert', () => {
	beforeEach(() => {
		_resetAssertionCountsForTest();
	});

	it('passes silently on truthy condition', () => {
		expect(() => assert(true, 'test.passes')).not.toThrow();
		expect(() => assert(1, 'test.passes')).not.toThrow();
		expect(() => assert('non-empty', 'test.passes')).not.toThrow();
		expect(() => assert({}, 'test.passes')).not.toThrow();
		expect(readAssertionCounts().size).toBe(0);
	});

	it('throws in test mode on falsy condition', () => {
		// vitest sets process.env.VITEST so we're in test mode here.
		expect(() => assert(false, 'test.fails')).toThrow('adapter-uws assert: test.fails');
		expect(() => assert(0, 'test.zero')).toThrow('adapter-uws assert: test.zero');
		expect(() => assert(null, 'test.null')).toThrow('adapter-uws assert: test.null');
		expect(() => assert(undefined, 'test.undef')).toThrow('adapter-uws assert: test.undef');
	});

	it('attaches the context payload to the thrown error', () => {
		try {
			assert(false, 'test.context', { foo: 'bar', topic: 'chat' });
			expect.fail('should have thrown');
		} catch (err) {
			expect(err.message).toBe('adapter-uws assert: test.context');
			expect(err.context).toEqual({ foo: 'bar', topic: 'chat' });
		}
	});

	it('increments the per-category violation counter', () => {
		expect(() => assert(false, 'test.counter-a')).toThrow();
		expect(() => assert(false, 'test.counter-a')).toThrow();
		expect(() => assert(false, 'test.counter-b')).toThrow();
		const counts = readAssertionCounts();
		expect(counts.get('test.counter-a')).toBe(2);
		expect(counts.get('test.counter-b')).toBe(1);
	});

	it('counter remains at zero for passing asserts', () => {
		assert(true, 'test.passing');
		assert(true, 'test.passing');
		assert(1, 'test.passing');
		expect(readAssertionCounts().get('test.passing')).toBeUndefined();
	});

	it('readAssertionCounts returns a live Map (not a snapshot)', () => {
		const a = readAssertionCounts();
		const b = readAssertionCounts();
		expect(a).toBe(b);
		expect(() => assert(false, 'test.live')).toThrow();
		expect(a.get('test.live')).toBe(1);
	});
});

describe('devAssert', () => {
	it('passes silently on truthy condition', () => {
		expect(() => devAssert(true, 'should not fire')).not.toThrow();
		expect(() => devAssert({ a: 1 }, 'should not fire')).not.toThrow();
	});

	it('throws in dev / test on falsy condition', () => {
		// NODE_ENV !== 'production' in vitest so devAssert is active.
		expect(() => devAssert(false, 'dev message'))
			.toThrow('adapter-uws devAssert: dev message');
	});

	it('attaches context to the thrown error', () => {
		try {
			devAssert(false, 'dev shape', { which: 'thing' });
			expect.fail('should have thrown');
		} catch (err) {
			expect(err.context).toEqual({ which: 'thing' });
		}
	});
});

// - isAuthOriginAccepted (CSRF defense for /__ws/auth) ----------------------

describe('isAuthOriginAccepted', () => {
	const baseCtx = {
		allowedOrigins: 'same-origin',
		isTls: false,
		hasUpgradeHook: false
	};

	it('rejects bare POST with no headers', () => {
		expect(isAuthOriginAccepted({}, baseCtx)).toBe(false);
	});

	it('rejects POST with only host (no Origin, no XHR header)', () => {
		expect(isAuthOriginAccepted({ host: 'app.example' }, baseCtx)).toBe(false);
	});

	it('accepts POST with x-requested-with: XMLHttpRequest', () => {
		expect(isAuthOriginAccepted(
			{ host: 'app.example', 'x-requested-with': 'XMLHttpRequest' },
			baseCtx
		)).toBe(true);
	});

	it('accepts x-requested-with case-insensitively', () => {
		expect(isAuthOriginAccepted(
			{ host: 'app.example', 'x-requested-with': 'xmlhttprequest' },
			baseCtx
		)).toBe(true);
		expect(isAuthOriginAccepted(
			{ host: 'app.example', 'x-requested-with': 'XmlHttpRequest' },
			baseCtx
		)).toBe(true);
	});

	it('rejects when x-requested-with has a different value', () => {
		expect(isAuthOriginAccepted(
			{ host: 'app.example', 'x-requested-with': 'fetch' },
			baseCtx
		)).toBe(false);
	});

	it('accepts POST with Sec-Fetch-Site: same-origin', () => {
		expect(isAuthOriginAccepted(
			{ host: 'app.example', 'sec-fetch-site': 'same-origin' },
			baseCtx
		)).toBe(true);
	});

	it('rejects POST with Sec-Fetch-Site: cross-site', () => {
		expect(isAuthOriginAccepted(
			{ host: 'app.example', 'sec-fetch-site': 'cross-site' },
			baseCtx
		)).toBe(false);
	});

	it('rejects POST with Sec-Fetch-Site: same-site (different subdomain)', () => {
		// Browsers stamp `same-site` for same-eTLD+1 cross-subdomain requests
		// (e.g. evil.app.example -> app.example). The auth endpoint refuses
		// this; only `same-origin` is accepted via the Sec-Fetch-Site path.
		expect(isAuthOriginAccepted(
			{ host: 'app.example', 'sec-fetch-site': 'same-site' },
			baseCtx
		)).toBe(false);
	});

	it('accepts POST with matching same-origin Origin header', () => {
		expect(isAuthOriginAccepted(
			{ host: 'app.example', origin: 'http://app.example' },
			baseCtx
		)).toBe(true);
	});

	it('rejects POST with cross-origin Origin header', () => {
		expect(isAuthOriginAccepted(
			{ host: 'app.example', origin: 'https://evil.example' },
			baseCtx
		)).toBe(false);
	});

	it('accepts when allowedOrigins is "*" and Origin is present', () => {
		expect(isAuthOriginAccepted(
			{ host: 'app.example', origin: 'https://anything.example' },
			{ ...baseCtx, allowedOrigins: '*' }
		)).toBe(true);
	});

	it('accepts when Origin is in allowedOrigins array', () => {
		expect(isAuthOriginAccepted(
			{ host: 'app.example', origin: 'https://app.example' },
			{ ...baseCtx, allowedOrigins: ['https://app.example'] }
		)).toBe(true);
	});

	it('rejects when Origin is missing even if upgrade hook is set on the underlying check', () => {
		// hasUpgradeHook is forced false inside isAuthOriginAccepted so the
		// auth endpoint cannot rely on the upgrade hook to authenticate
		// non-browser callers; only x-requested-with / Sec-Fetch-Site /
		// matching Origin can authorize this endpoint.
		expect(isAuthOriginAccepted(
			{ host: 'app.example' },
			{ ...baseCtx, hasUpgradeHook: true }
		)).toBe(false);
	});
});

// - describeUnsafeSameOriginConfig (startup misconfig detector) -----------

describe('describeUnsafeSameOriginConfig', () => {
	const safeBase = {
		allowedOrigins: 'same-origin',
		hasOriginEnv: false,
		hasHostHeader: false,
		isTls: false,
		hasUpgradeHook: false,
		optOut: false
	};

	it('returns null for the safe defaults: allowedOrigins is "*"', () => {
		expect(describeUnsafeSameOriginConfig({ ...safeBase, allowedOrigins: '*' })).toBeNull();
	});

	it('returns null for explicit allowlist (not same-origin policy)', () => {
		expect(describeUnsafeSameOriginConfig({
			...safeBase,
			allowedOrigins: ['https://app.example']
		})).toBeNull();
	});

	it('returns null when ORIGIN env is set (host pin via fixed origin)', () => {
		expect(describeUnsafeSameOriginConfig({ ...safeBase, hasOriginEnv: true })).toBeNull();
	});

	it('returns null when HOST_HEADER env is set (host pin via trusted proxy header)', () => {
		expect(describeUnsafeSameOriginConfig({ ...safeBase, hasHostHeader: true })).toBeNull();
	});

	it('returns null when isTls (native TLS terminates the connection)', () => {
		expect(describeUnsafeSameOriginConfig({ ...safeBase, isTls: true })).toBeNull();
	});

	it('returns null when upgrade hook is present (hook authenticates the connection)', () => {
		expect(describeUnsafeSameOriginConfig({ ...safeBase, hasUpgradeHook: true })).toBeNull();
	});

	it('returns null when explicitly opted out', () => {
		expect(describeUnsafeSameOriginConfig({ ...safeBase, optOut: true })).toBeNull();
	});

	it('returns an error string for the bare misconfig (no host pin, no upgrade hook)', () => {
		const err = describeUnsafeSameOriginConfig(safeBase);
		expect(typeof err).toBe('string');
		expect(err).toMatch(/same-origin/);
		expect(err).toMatch(/ORIGIN env unset/);
		expect(err).toMatch(/unsafeSameOriginWithoutHostPin/);
		expect(err).toContain('  - ORIGIN=https://example.com (behind a TLS proxy, with ADDRESS_HEADER=x-forwarded-for and TRUSTED_PROXIES=<proxy-ip>)');
		expect(err).toContain('  - SSL_CERT + SSL_KEY for native TLS (no proxy needed)');
		expect(err).toContain('  - PROTOCOL_HEADER=x-forwarded-proto + HOST_HEADER=x-forwarded-host (only for apps serving several host names behind a proxy that refuses every other host name; see docs/proxies.md)');
		expect(err.indexOf('  - ORIGIN=https://example.com')).toBeLessThan(err.indexOf('  - PROTOCOL_HEADER=x-forwarded-proto'));
		expect(err).not.toMatch(/flexible proxy/i);
	});

	it('applies envPrefix to every setting named in the host-pin refusal', () => {
		const err = describeUnsafeSameOriginConfig({ ...safeBase, envPrefix: 'APP_' });
		expect(typeof err).toBe('string');
		expect(err).toContain('APP_ORIGIN env unset, APP_HOST_HEADER env unset, no APP_SSL_CERT/APP_SSL_KEY for native TLS');
		expect(err).toContain('  - APP_ORIGIN=https://example.com (behind a TLS proxy, with APP_ADDRESS_HEADER=x-forwarded-for and APP_TRUSTED_PROXIES=<proxy-ip>)');
		expect(err).toContain('  - APP_SSL_CERT + APP_SSL_KEY for native TLS (no proxy needed)');
		expect(err).toContain('  - APP_PROTOCOL_HEADER=x-forwarded-proto + APP_HOST_HEADER=x-forwarded-host (only for apps serving several host names behind a proxy that refuses every other host name; see docs/proxies.md)');
		expect(err.indexOf('  - APP_ORIGIN=https://example.com')).toBeLessThan(err.indexOf('  - APP_PROTOCOL_HEADER=x-forwarded-proto'));
		expect(err).not.toMatch(/flexible proxy/i);
	});
});

// - BREACH defense: credentialed requests skip dynamic compression ----------
// Inline copy of the credential-detection predicate from src/runtime/handler.js.
// The handler computes `respAcceptEncoding`, which is later passed to
// writeResponse(); writeResponse() compresses only when its
// `acceptEncoding` argument is truthy. Suppressing the value to '' for
// credentialed requests therefore disables compression on the BREACH attack
// surface without touching the writer.
function deriveAcceptEncodingForResponse(headers, optInCompressCredentialed) {
	const isCredentialedRequest = !!(headers.cookie || headers.authorization);
	return (isCredentialedRequest && !optInCompressCredentialed)
		? ''
		: headers['accept-encoding'];
}

describe('BREACH defense: dynamic compression skipped for credentialed responses', () => {
	it('passes accept-encoding through for an anonymous request', () => {
		expect(deriveAcceptEncodingForResponse(
			{ 'accept-encoding': 'br, gzip' },
			false
		)).toBe('br, gzip');
	});

	it('suppresses accept-encoding when a Cookie header is present', () => {
		expect(deriveAcceptEncodingForResponse(
			{ cookie: 'sid=abc', 'accept-encoding': 'br, gzip' },
			false
		)).toBe('');
	});

	it('suppresses accept-encoding when an Authorization header is present', () => {
		expect(deriveAcceptEncodingForResponse(
			{ authorization: 'Bearer x', 'accept-encoding': 'br, gzip' },
			false
		)).toBe('');
	});

	it('suppresses accept-encoding when both Cookie and Authorization are present', () => {
		expect(deriveAcceptEncodingForResponse(
			{ cookie: 'sid=abc', authorization: 'Bearer x', 'accept-encoding': 'gzip' },
			false
		)).toBe('');
	});

	it('opt-in compressCredentialedResponses=true restores the original accept-encoding', () => {
		expect(deriveAcceptEncodingForResponse(
			{ cookie: 'sid=abc', 'accept-encoding': 'br, gzip' },
			true
		)).toBe('br, gzip');
		expect(deriveAcceptEncodingForResponse(
			{ authorization: 'Bearer x', 'accept-encoding': 'gzip' },
			true
		)).toBe('gzip');
	});

	it('returns undefined when no accept-encoding header was sent (no compression possible)', () => {
		expect(deriveAcceptEncodingForResponse({}, false)).toBeUndefined();
		expect(deriveAcceptEncodingForResponse({ cookie: 'sid=abc' }, false)).toBe('');
	});
});

// - addressScope (proxy-collapse heuristic) ----------------------------------

describe('addressScope', () => {
	it('classifies IPv4 loopback', () => {
		expect(addressScope('127.0.0.1')).toBe('loopback');
		expect(addressScope('127.255.255.254')).toBe('loopback');
	});

	it('classifies RFC1918 private IPv4', () => {
		expect(addressScope('10.0.0.1')).toBe('private');
		expect(addressScope('172.16.0.1')).toBe('private');
		expect(addressScope('172.31.255.255')).toBe('private');
		expect(addressScope('192.168.1.1')).toBe('private');
		// docker default bridge gateway - the canonical collapse case
		expect(addressScope('172.17.0.1')).toBe('private');
	});

	it('does not over-claim the 172.16/12 range', () => {
		expect(addressScope('172.15.0.1')).toBe('public');
		expect(addressScope('172.32.0.1')).toBe('public');
	});

	it('classifies link-local IPv4', () => {
		expect(addressScope('169.254.0.1')).toBe('link-local');
	});

	it('classifies public IPv4', () => {
		expect(addressScope('8.8.8.8')).toBe('public');
		expect(addressScope('203.0.113.7')).toBe('public');
	});

	it('unwraps IPv4-mapped IPv6 and classifies the embedded IPv4', () => {
		expect(addressScope('::ffff:127.0.0.1')).toBe('loopback');
		expect(addressScope('::ffff:10.0.0.1')).toBe('private');
		expect(addressScope('::ffff:172.17.0.1')).toBe('private');
		expect(addressScope('::ffff:8.8.8.8')).toBe('public');
	});

	it('classifies IPv6 loopback and unique-local', () => {
		expect(addressScope('::1')).toBe('loopback');
		expect(addressScope('fd00::1')).toBe('private'); // fd00::/8
		expect(addressScope('fc00::1')).toBe('private'); // fc00::/8
	});

	it('classifies IPv6 link-local and public', () => {
		expect(addressScope('fe80::1')).toBe('link-local');
		expect(addressScope('feb0::1')).toBe('link-local');
		expect(addressScope('2001:db8::1')).toBe('public');
	});

	it('strips zone ids and brackets', () => {
		expect(addressScope('fe80::1%eth0')).toBe('link-local');
		expect(addressScope('[::1]')).toBe('loopback');
	});

	it('returns unknown for empty / unspecified / malformed input', () => {
		expect(addressScope('')).toBe('unknown');
		expect(addressScope('::')).toBe('unknown');
		expect(addressScope('999.1.1.1')).toBe('unknown');
		expect(addressScope('not-an-ip')).toBe('unknown');
	});
});

describe('content-disposition filename cannot split the response', () => {
	it('strips control characters, not just the quote and backslash', () => {
		// A newline is legal in a POSIX filename and ends the header field on
		// the wire, so the rest of the name would land as further headers - or,
		// after a blank line, as a second response body. Previously only the
		// quote and backslash were removed, so all of these shipped intact.
		expect(contentDispositionValue('report\r\nx-injected: 1.zip'))
			.toBe('attachment; filename="reportx-injected: 1.zip"');
		expect(contentDispositionValue('a\nb.zip')).toBe('attachment; filename="ab.zip"');
		expect(contentDispositionValue('a\rb.zip')).toBe('attachment; filename="ab.zip"');
		expect(contentDispositionValue('a\0b.zip')).toBe('attachment; filename="ab.zip"');
		expect(contentDispositionValue('a\u007fb.zip')).toBe('attachment; filename="ab.zip"');
		expect(contentDispositionValue('a\tb.zip')).toBe('attachment; filename="ab.zip"');
	});

	it('never emits a value containing a header terminator, whatever the name', () => {
		// The class assertion behind the cases above: re-derived from the
		// RETURNED value rather than from the strip expression, so it holds
		// wherever the strip list is drawn.
		for (let code = 0; code < 0x80; code++) {
			const value = contentDispositionValue(`a${String.fromCharCode(code)}b.zip`);
			expect(/[\r\n\0]/.test(value), `char ${code} survived into the header`).toBe(false);
		}
	});

	it('leaves an ordinary name alone', () => {
		expect(contentDispositionValue('package.tar')).toBe('attachment; filename="package.tar"');
		expect(contentDispositionValue('my report (final).zip')).toBe('attachment; filename="my report (final).zip"');
	});
});
