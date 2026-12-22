import { describe, it, expect } from 'vitest';
import { declaresBodyPastCap, isDedupBufferable, PublicKeys, readBodyUpTo, requestMayShare, responseMayBeCompressed, responseMayBeShared, SSR_SHARING_CONTRACT, streamOwnedBytes } from '../src/runtime/handler/ssr-dedup.js';

const resp = (headers) => ({ headers: new Headers(headers) });

describe('responseMayBeShared', () => {
	const shared = (headers, init = {}) => responseMayBeShared(new Response(init.body === undefined ? 'x' : init.body, { status: init.status ?? 200, headers }));
	it('needs a Cache-Control that grants shared caching', () => {
		expect(shared({})).toBe(false);
		expect(shared({ 'cache-control': '' })).toBe(false);
		expect(shared({ 'cache-control': 'max-age=60' })).toBe(false);
		expect(shared({ 'cache-control': 'public' })).toBe(true);
		expect(shared({ 'cache-control': 'public, max-age=0' })).toBe(true);
		expect(shared({ 'cache-control': 'public, max-age=60' })).toBe(true);
		expect(shared({ 'cache-control': 'max-age=60,s-maxage=60' })).toBe(true);
		expect(shared({ 'cache-control': 'PUBLIC' })).toBe(true);
		expect(shared({ 'cache-control': ' \tPublic\t , max-age=1' })).toBe(true);
	});
	it('declares its sharing contract marker as frozen metadata', () => {
		expect(Object.isFrozen(SSR_SHARING_CONTRACT)).toBe(true);
		expect(SSR_SHARING_CONTRACT).toEqual({
			version: 2,
			sMaxAgeZeroDeclines: true
		});
	});
	it('declines zero s-maxage alone and alongside public', () => {
		expect(shared({ 'cache-control': 's-maxage=0' })).toBe(false);
		expect(shared({ 'cache-control': 's-maxage=00' })).toBe(false);
		expect(shared({ 'cache-control': 's-maxage=00000000000000000000000000000000' })).toBe(false);
		expect(shared({ 'cache-control': 'S-MaxAge=0' })).toBe(false);
		expect(shared({ 'cache-control': 'S-MAXAGE=0' })).toBe(false);
		expect(shared({ 'cache-control': 'public, s-maxage=0' })).toBe(false);
		expect(shared({ 'cache-control': 's-maxage=0, public' })).toBe(false);
		expect(shared({ 'cache-control': 'public, s-maxage=00' })).toBe(false);
		expect(shared({ 'cache-control': 'public, S-MaxAge=0' })).toBe(false);
		expect(shared({ 'cache-control': 'public, max-age=60, s-maxage=0' })).toBe(false);
	});
	it('accepts unquoted positive integer s-maxage alone and alongside public', () => {
		expect(shared({ 'cache-control': 's-maxage=1' })).toBe(true);
		expect(shared({ 'cache-control': 's-maxage=60' })).toBe(true);
		expect(shared({ 'cache-control': 's-maxage=01' })).toBe(true);
		expect(shared({ 'cache-control': 's-maxage=060' })).toBe(true);
		expect(shared({ 'cache-control': 'S-MaxAge=60' })).toBe(true);
		expect(shared({ 'cache-control': 'S-MAXAGE=60' })).toBe(true);
		expect(shared({ 'cache-control': ' \ts-maxage=60\t , public' })).toBe(true);
		expect(shared({ 'cache-control': 'public, s-maxage=60' })).toBe(true);
		expect(shared({ 'cache-control': 's-maxage=60, public' })).toBe(true);
		expect(shared({ 'cache-control': 's-maxage=99999999999999999999999999999999' })).toBe(true);
	});
	it.each([
		's-maxage',
		's-maxage=',
		's-maxage=   ',
		's-maxage=abc',
		's-maxage=-1',
		's-maxage=-0',
		's-maxage=+60',
		's-maxage=1.5',
		's-maxage=60s',
		's-maxage=1e2',
		's-maxage=0x10',
		's-maxage=NaN',
		's-maxage=Infinity',
		's-maxage=60 0',
		's-maxage=60=1',
		's-maxage = 60',
		's-maxage= 60',
		's-maxage =60',
		's-maxage = 0',
		's-maxage="0"',
		's-maxage="00"',
		's-maxage="60"',
		's-maxage=""',
		's-maxage="abc"',
		's-maxage="\\6\\0"',
		's-maxage="60',
		's-maxage="60"x',
		's-maxage=6"0'
	])('fails closed on missing, invalid, or quoted %s alone and alongside public', (directive) => {
		expect(shared({ 'cache-control': directive })).toBe(false);
		expect(shared({ 'cache-control': 'public, ' + directive })).toBe(false);
		expect(shared({ 'cache-control': directive + ', public' })).toBe(false);
	});
	it('handles repeated s-maxage directives within one header and across multiple Cache-Control headers', () => {
		expect(shared({ 'cache-control': 's-maxage=60, s-maxage=0' })).toBe(false);
		expect(shared({ 'cache-control': 's-maxage=0, s-maxage=60' })).toBe(false);
		expect(shared({ 'cache-control': 'public, s-maxage=60, s-maxage=0' })).toBe(false);
		expect(shared({ 'cache-control': 'public, s-maxage=0, s-maxage=60' })).toBe(false);
		expect(shared({ 'cache-control': 's-maxage=60, s-maxage=abc' })).toBe(false);
		expect(shared({ 'cache-control': 's-maxage=abc, s-maxage=60' })).toBe(false);
		expect(shared({ 'cache-control': 's-maxage=60, s-maxage' })).toBe(false);
		expect(shared({ 'cache-control': 's-maxage=60, s-maxage=' })).toBe(false);
		expect(shared({ 'cache-control': 's-maxage=60, s-maxage="60"' })).toBe(false);
		expect(shared({ 'cache-control': 's-maxage=60, s-maxage="0"' })).toBe(false);
		expect(shared({ 'cache-control': 's-maxage=60, s-maxage=60' })).toBe(true);
		expect(shared({ 'cache-control': 's-maxage=60, s-maxage=120' })).toBe(true);
		expect(shared({ 'cache-control': 's-maxage=120, s-maxage=60' })).toBe(true);
		expect(shared({ 'cache-control': 'public, s-maxage=60, s-maxage=120' })).toBe(true);
		expect(shared([['cache-control', 's-maxage=60'], ['cache-control', 's-maxage=0']])).toBe(false);
		expect(shared([['cache-control', 's-maxage=0'], ['cache-control', 's-maxage=60']])).toBe(false);
		expect(shared([['cache-control', 'public'], ['cache-control', 's-maxage=0']])).toBe(false);
		expect(shared([['cache-control', 's-maxage=0'], ['cache-control', 'public']])).toBe(false);
		expect(shared([['cache-control', 'public'], ['cache-control', 's-maxage=invalid']])).toBe(false);
		expect(shared([['cache-control', 's-maxage=60'], ['cache-control', 's-maxage=120']])).toBe(true);
		expect(shared([['cache-control', 'public'], ['cache-control', 's-maxage=60']])).toBe(true);
	});
	it('ignores fake s-maxage tokens inside quoted extension parameters and keeps compression unaffected by quoted s-maxage', () => {
		expect(shared({ 'cache-control': 'x="public, s-maxage=60"' })).toBe(false);
		expect(shared({ 'cache-control': 'public, x="s-maxage=0"' })).toBe(true);
		expect(shared({ 'cache-control': 'public, x="a\\", s-maxage=0"' })).toBe(true);
		expect(shared({ 'cache-control': 'x="a\\\\", s-maxage=0, public' })).toBe(false);
		expect(shared({ 'cache-control': 'public, x="a\\\\", s-maxage=0' })).toBe(false);
		expect(shared({ 'cache-control': 'public, __proto__=1, constructor=2, toString=3' })).toBe(true);
		expect(shared({ 'cache-control': 's-maxage=60\x0b' })).toBe(false);
		expect(shared({ 'cache-control': 's-maxage=60\xa0' })).toBe(false);
		expect(responseMayBeShared(/** @type {any} */ ({
			status: 200,
			body: {},
			headers: { get: (k) => (k === 'cache-control' ? 's-maxage=\u0666\u0660' : null), has: () => false }
		}))).toBe(false);
		expect(shared({ 'cache-control': 'public', vary: 's-maxage' })).toBe(false);
		expect(responseMayBeCompressed(new Headers({ 'cache-control': 's-maxage="0", x="no-transform"' }))).toBe(true);
		expect(responseMayBeCompressed(new Headers({ 'cache-control': 's-maxage="0", no-transform' }))).toBe(false);
		expect(responseMayBeCompressed(new Headers({ 'cache-control': '="a, no-transform"' }))).toBe(false);
	});
	it('reads whole member names only', () => {
		expect(shared({ 'cache-control': 'publicity' })).toBe(false);
		expect(shared({ 'cache-control': 'publi' })).toBe(false);
		expect(shared({ 'cache-control': 'x-public' })).toBe(false);
		expect(shared({ 'cache-control': 'public, no-cachex' })).toBe(true);
		expect(shared({ 'cache-control': 'public, privat' })).toBe(true);
	});
	it('skips arguments, a quoted one whole with its commas and escaped quotes', () => {
		expect(shared({ 'cache-control': 'max-age="public", x' })).toBe(false);
		expect(shared({ 'cache-control': 'x="a, public, b"' })).toBe(false);
		expect(shared({ 'cache-control': 'x="a\\", public", max-age=1' })).toBe(false);
		expect(shared({ 'cache-control': 'public, x="a, private, b"' })).toBe(true);
		expect(shared({ 'cache-control': 'public, x = "a, no-store", y' })).toBe(true);
	});
	it('fails closed on unterminated or malformed quoted arguments while allowing properly closed ones', () => {
		expect(shared({ 'cache-control': 'public, x="a, private' })).toBe(false);
		expect(shared({ 'cache-control': 'public, x="a\\"' })).toBe(false);
		expect(shared({ 'cache-control': 's-maxage=60, x="unterminated' })).toBe(false);
		expect(shared({ 'cache-control': 'public, x="\\' })).toBe(false);
		expect(shared({ 'cache-control': 'public, x="' })).toBe(false);
		expect(shared({ 'cache-control': 'public, x="a" y="unterminated' })).toBe(false);
		expect(shared({ 'cache-control': 'public, x="a" private' })).toBe(false);
		expect(shared({ 'cache-control': 'public, x="a"; private' })).toBe(false);
		expect(shared({ 'cache-control': 'public, x="a""b, private"' })).toBe(false);
		expect(shared({ 'cache-control': 'public, x="\\\\""' })).toBe(false);
		expect(shared({ 'cache-control': 'public, x=a"unterminated' })).toBe(false);
		expect(shared({ 'cache-control': 'public, x=a"b, private"' })).toBe(false);
		expect(shared({ 'cache-control': 'public, "a, private"' })).toBe(false);
		expect(shared({ 'cache-control': 'public', vary: 'Accept="unterminated' })).toBe(false);
		expect(shared({ 'cache-control': 'public, x="a, private, b"' })).toBe(true);
		expect(shared({ 'cache-control': 'public, ="a, private"' })).toBe(false);
		expect(shared({ 'cache-control': 'public, ="a, s-maxage=0"' })).toBe(false);
		expect(shared({ 'cache-control': 'public, x=""' })).toBe(true);
		expect(shared({ 'cache-control': 'public, x="a\\\\"' })).toBe(true);
		expect(shared({ 'cache-control': 'public, x="a\\", private", y' })).toBe(true);
		expect(shared({ 'cache-control': 'public, x = "a" , y' })).toBe(true);
	});
	it('refuses a directive that touches a character no token may have', () => {
		// A no-break space, other white space HTTP does not know, control
		// characters and separators, wherever they can hide a directive.
		for (const c of ['\u00a0', '\u000b', '\u000c', '\u0085', '\u00ad', '\u0001', '\u007f', ';', '/', '(', '\\', '\u00e9']) {
			for (const name of ['private', 'no-store', 'no-cache', 's-maxage=0', 'S-MaxAge=0']) {
				const eq = name.replace('=', c + '=');
				for (const list of [c + name, name + c, c + ' ' + name, name + ' ' + c, eq, name.replace('=', '=' + c), name.replace('-', c), 'max-age=60' + c + name, 'max-age=60 ' + c + name]) {
					if (list === name) continue;
					for (const value of ['public, ' + list, 'public,' + list, list + ',public', 's-maxage=60, ' + list + ', public']) {
						expect(shared({ 'cache-control': value }), JSON.stringify(value)).toBe(false);
					}
				}
			}
		}
		// A space or tab in place of the comma hides one as well.
		for (const value of ['public, max-age=60 private', 'public, immutable\tno-store', 'public, x private']) {
			expect(shared({ 'cache-control': value }), value).toBe(false);
		}
	});
	it('keeps sharing for valid lists, every token character and any quoted text', () => {
		for (const value of [
			'public, max-age=31536000, immutable', 'public , max-age=60 , stale-while-revalidate=30 ', 'public,,max-age=1,', 'public, x=',
			"public, !#$%&'*+-.^_`|~09azAZ=!#$%&'*+-.^_`|~09azAZ", 'public, x="a\u00a0b; (private)"'
		]) expect(shared({ 'cache-control': value }), value).toBe(true);
	});
	it('decides about compression as before when a name is no token', () => {
		const compressed = (value) => responseMayBeCompressed(new Headers({ 'cache-control': value }));
		expect(compressed('public, \u00a0private')).toBe(true);
		expect(compressed('public, \u00a0private, no-transform')).toBe(false);
		expect(compressed('public, max-age=60 private, no-transform')).toBe(false);
		expect(compressed('no-transform\u00a0')).toBe(true);
	});
	it.each(['private', 'no-store', 'no-cache', 'private, no-store', 'private="x-user"', 'no-cache="set-cookie"'])(
		'refuses public combined with %s', (directive) => {
			expect(shared({ 'cache-control': 'public, ' + directive })).toBe(false);
			expect(shared({ 'cache-control': directive + ', s-maxage=60' })).toBe(false);
		}
	);
	it('refuses a response that sets a cookie or carries its own Content-Encoding', () => {
		expect(shared({ 'cache-control': 'public', 'set-cookie': 'a=1' })).toBe(false);
		expect(shared({ 'cache-control': 'public', 'content-encoding': 'br' })).toBe(false);
	});
	it('refuses a partial answer and an answer without a body', () => {
		expect(shared({ 'cache-control': 'public', 'content-range': 'bytes 0-0/9' }, { status: 206 })).toBe(false);
		expect(shared({ 'cache-control': 'public' }, { body: null })).toBe(false);
		expect(shared({ 'cache-control': 'public' }, { status: 404 })).toBe(true);
	});
	it('refuses Vary on anything but Accept-Encoding and Accept', () => {
		expect(shared({ 'cache-control': 'public', vary: 'Accept-Encoding, Accept' })).toBe(true);
		expect(shared({ 'cache-control': 'public', vary: ' , accept' })).toBe(true);
		expect(shared({ 'cache-control': 'public', vary: 'accept, x-tenant' })).toBe(false);
		expect(shared({ 'cache-control': 'public', vary: '*' })).toBe(false);
		expect(shared({ 'cache-control': 'public', vary: 'Accept-Language' })).toBe(false);
	});
});

describe('requestMayShare', () => {
	it('takes part by default', () => {
		expect(requestMayShare({})).toBe(true);
		expect(requestMayShare({ 'cache-control': 'max-age=0' })).toBe(true);
		expect(requestMayShare({ 'cache-control': 'x="no-cache"' })).toBe(true);
		expect(requestMayShare({ pragma: 'x-other' })).toBe(true);
		expect(requestMayShare({ pragma: 'no-store' })).toBe(true);
	});
	it.each([
		[{ 'proxy-authorization': 'Basic eDp5' }],
		[{ 'proxy-authorization': '' }],
		[{ 'cache-control': 'no-cache' }],
		[{ 'cache-control': 'max-age=0, No-Store' }],
		[{ 'cache-control': 'no-cache="set-cookie"' }],
		[{ pragma: 'x, NO-CACHE' }],
		[{ 'cache-control': 'max-age=0, \u00a0no-cache' }],
		[{ 'cache-control': 'max-age=0 no-store' }],
		[{ pragma: 'no-cache\u000b' }],
		[{ range: 'bytes=0-1' }],
		[{ 'if-none-match': '"a"' }],
		[{ 'if-modified-since': 'Mon, 30 Nov 2026 00:00:00 GMT' }],
		[{ 'if-range': '"a"' }],
		[{ 'if-match': '"a"' }],
		[{ 'if-unmodified-since': 'Mon, 30 Nov 2026 00:00:00 GMT' }],
		[{ 'x-sveltekit-pathname': '/a' }],
		[{ 'x-sveltekit-search': '?b' }],
		[{ 'x-sveltekit-error': 'true' }]
	])('renders on its own for %o', (headers) => {
		expect(requestMayShare(headers)).toBe(false);
	});
	it('fails closed on unterminated or malformed quoted Cache-Control or Pragma arguments', () => {
		expect(requestMayShare({ 'cache-control': 'x="a, no-cache' })).toBe(false);
		expect(requestMayShare({ 'cache-control': 'max-age=0, x="a\\"' })).toBe(false);
		expect(requestMayShare({ 'cache-control': 'x="unterminated' })).toBe(false);
		expect(requestMayShare({ 'cache-control': 'x="a" no-cache' })).toBe(false);
		expect(requestMayShare({ 'cache-control': 'x="a" y="unterminated' })).toBe(false);
		expect(requestMayShare({ 'cache-control': 'x=a"b, no-cache"' })).toBe(false);
		expect(requestMayShare({ 'cache-control': '"a, no-cache"' })).toBe(false);
		expect(requestMayShare({ 'cache-control': '="a, no-cache"' })).toBe(false);
		expect(requestMayShare({ pragma: 'x="a, no-cache' })).toBe(false);
		expect(requestMayShare({ pragma: 'x="unterminated' })).toBe(false);
		expect(requestMayShare({ pragma: 'x="a" no-cache' })).toBe(false);
		expect(requestMayShare({ 'cache-control': 'x=""' })).toBe(true);
		expect(requestMayShare({ 'cache-control': 'x="a\\", no-cache", max-age=0' })).toBe(true);
		expect(requestMayShare({ 'cache-control': 'x="a" , max-age=0' })).toBe(true);
		expect(requestMayShare({ pragma: 'x="a, no-cache", y' })).toBe(true);
	});
});

describe('PublicKeys', () => {
	const clock = () => {
		let t = 1000;
		const now = () => t;
		now.advance = (ms) => { t += ms; };
		return now;
	};
	const HTML = 'text/html';
	const JSON_ = 'application/json';
	const make = (now, options = {}) => new PublicKeys({ keys: 8, accepts: 4, ttl: 100, keyLength: 64, acceptLength: 32, now, ...options });
	it('holds a key from a public answer until its time runs out, and each public answer restarts it', () => {
		const now = clock();
		const keys = make(now);
		expect(keys.has('a', HTML)).toBe(false);
		keys.note('a', HTML, true);
		now.advance(99);
		expect(keys.has('a', HTML)).toBe(true);
		keys.note('a', HTML, true);
		now.advance(99);
		expect(keys.has('a', HTML)).toBe(true);
		now.advance(1);
		expect(keys.has('a', HTML)).toBe(false);
		expect(keys.size).toBe(0);
	});
	it('holds a key for the Accept its public answer was rendered for', () => {
		const keys = make(clock());
		keys.note('a', HTML, true);
		expect(keys.has('a', JSON_)).toBe(false);
		expect(keys.has('a', undefined)).toBe(false);
		keys.note('b', undefined, true);
		expect(keys.has('b', undefined)).toBe(true);
		expect(keys.has('b', '')).toBe(false);
	});
	it('holds the public answers of several Accept values of one key side by side', () => {
		const keys = make(clock());
		keys.note('a', HTML, true);
		keys.note('a', JSON_, true);
		keys.note('a', undefined, true);
		for (const accept of [HTML, JSON_, undefined]) expect(keys.has('a', accept)).toBe(true);
		expect(keys.size).toBe(1);
	});
	it('drops an Accept value when a render for it answers otherwise, and keeps the others', () => {
		const keys = make(clock());
		keys.note('a', HTML, true);
		keys.note('a', JSON_, true);
		keys.note('a', JSON_, false);
		expect(keys.has('a', JSON_)).toBe(false);
		expect(keys.has('a', HTML)).toBe(true);
		keys.note('a', 'text/plain', false);
		expect(keys.has('a', HTML)).toBe(true);
		keys.note('a', HTML, false);
		expect(keys.has('a', HTML)).toBe(false);
		expect(keys.size).toBe(0);
		keys.note('b', HTML, false);
		expect(keys.size).toBe(0);
	});
	it('lets each Accept value of a key run out on its own', () => {
		const now = clock();
		const keys = make(now);
		keys.note('a', HTML, true);
		now.advance(50);
		keys.note('a', JSON_, true);
		now.advance(50);
		expect(keys.has('a', HTML)).toBe(false);
		expect(keys.has('a', JSON_)).toBe(true);
		now.advance(50);
		expect(keys.has('a', JSON_)).toBe(false);
		expect(keys.size).toBe(0);
	});
	it('holds at most its count of Accept values per key, dropping the one used least recently', () => {
		const now = clock();
		const keys = make(now, { accepts: 2 });
		keys.note('a', HTML, true);
		now.advance(1);
		keys.note('a', JSON_, true);
		now.advance(1);
		// A request that leads on a value uses it, so the value answered
		// earlier is the one still in use.
		expect(keys.has('a', HTML)).toBe(true);
		now.advance(1);
		keys.note('a', undefined, true);
		expect(keys.has('a', JSON_)).toBe(false);
		expect(keys.has('a', HTML)).toBe(true);
		expect(keys.has('a', undefined)).toBe(true);
	});
	it('outlasts any number of new values with the one requests keep leading on', () => {
		const now = clock();
		const keys = make(now, { accepts: 4 });
		keys.note('a', HTML, true);
		for (let i = 0; i < 20; i++) {
			now.advance(1);
			expect(keys.has('a', HTML)).toBe(true);
			now.advance(1);
			keys.note('a', 'x/' + i, true);
		}
		expect(keys.has('a', HTML)).toBe(true);
	});
	it('holds at most its count of keys, dropping the one used least recently', () => {
		const now = clock();
		const keys = make(now, { keys: 3 });
		for (const key of ['a', 'b', 'c']) { keys.note(key, HTML, true); now.advance(1); }
		expect(keys.has('a', HTML)).toBe(true);
		now.advance(1);
		keys.note('d', HTML, true);
		expect(keys.size).toBe(3);
		expect(keys.has('b', HTML)).toBe(false);
		for (const key of ['a', 'c', 'd']) expect(keys.has(key, HTML)).toBe(true);
	});
	it('holds no key or Accept longer than its limit', () => {
		const keys = make(clock(), { keyLength: 8, acceptLength: 4 });
		keys.note('abcdefgh', 'a/bc', true);
		keys.note('abcdefghi', 'a/bc', true);
		keys.note('k', 'a/bcd', true);
		keys.note('m', undefined, true);
		expect(keys.has('abcdefgh', 'a/bc')).toBe(true);
		expect(keys.has('abcdefghi', 'a/bc')).toBe(false);
		expect(keys.has('k', 'a/bcd')).toBe(false);
		expect(keys.has('m', undefined)).toBe(true);
		expect(keys.size).toBe(2);
	});
});

describe('declaresBodyPastCap', () => {
	it('rules sharing out from a declared length past the cap, and nothing else', () => {
		expect(declaresBodyPastCap(resp({ 'content-length': '1000' }), 999)).toBe(true);
		expect(declaresBodyPastCap(resp({ 'content-length': '999' }), 999)).toBe(false);
		expect(declaresBodyPastCap(resp({}), 999)).toBe(false);
		// A length that is not a number decides nothing; the body is read instead.
		expect(declaresBodyPastCap(resp({ 'content-length': 'abc' }), 999)).toBe(false);
	});
});

describe('readBodyUpTo', () => {
	it('owns a completed body shared by independent read-only response writers', async () => {
		const source = new Uint8Array([37, 41]);
		const result = await readBodyUpTo(new Response(streamOwnedBytes(source)).body, 16);
		expect(result.complete).toBe(true);
		expect(result.bytes.buffer).not.toBe(source.buffer);
		source.fill(0);
		const first = new Response(streamOwnedBytes(result.bytes));
		const gone = new Response(streamOwnedBytes(result.bytes));
		const last = new Response(streamOwnedBytes(result.bytes));
		await gone.body.cancel();
		for (const response of [first, last]) {
			const reader = response.body.getReader();
			const { value } = await reader.read();
			expect(value).toBe(result.bytes);
			expect([...value]).toEqual([37, 41]);
			expect((await reader.read()).done).toBe(true);
		}
	});

	const stream = (chunks, onCancel) => new ReadableStream({
		pull(controller) {
			const next = chunks.shift();
			if (next === undefined) controller.close();
			else controller.enqueue(next);
		},
		cancel(reason) { onCancel?.(reason); }
	});
	const bytes = (n, fill) => new Uint8Array(n).fill(fill);

	it('returns the whole body when it ends within the cap', async () => {
		const read = await readBodyUpTo(stream([bytes(3, 1), bytes(4, 2)]), 100);
		expect(read.complete).toBe(true);
		if (read.complete) expect([...read.bytes]).toEqual([1, 1, 1, 2, 2, 2, 2]);
	});

	it('a body exactly at the cap is within it', async () => {
		const read = await readBodyUpTo(stream([bytes(5, 1), bytes(5, 2)]), 10);
		expect(read.complete).toBe(true);
	});

	it('stops reading the moment the cap is passed, and the stream replays what was read then continues', async () => {
		const pulled = [];
		const source = new ReadableStream({
			pull(controller) {
				pulled.push(pulled.length);
				if (pulled.length <= 5) controller.enqueue(bytes(4, pulled.length));
				else controller.close();
			}
		});
		const read = await readBodyUpTo(source, 6);
		expect(read.complete).toBe(false);
		// Two chunks (8 bytes) pass a cap of 6; the third was never asked for.
		// One extra pull is the stream's own read-ahead, never more.
		expect(pulled.length).toBeLessThanOrEqual(3);
		if (read.complete) return;
		const out = [];
		const reader = read.stream.getReader();
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			out.push(...value);
		}
		expect(out).toEqual([...bytes(4, 1), ...bytes(4, 2), ...bytes(4, 3), ...bytes(4, 4), ...bytes(4, 5)]);
	});

	it('cancelling the continuation cancels the source', async () => {
		let cancelled = null;
		const read = await readBodyUpTo(stream([bytes(8, 1), bytes(8, 2), bytes(8, 3)], (reason) => { cancelled = reason; }), 4);
		expect(read.complete).toBe(false);
		if (read.complete) return;
		await read.stream.cancel('client gone');
		expect(cancelled).toBe('client gone');
	});
});

describe('isDedupBufferable (SSR dedup gate)', () => {
	it('refuses to buffer an SSE (text/event-stream) response - it never ends', () => {
		expect(isDedupBufferable(resp({ 'content-type': 'text/event-stream' }))).toBe(false);
		expect(isDedupBufferable(resp({ 'content-type': 'text/event-stream; charset=utf-8' }))).toBe(false);
	});

	it('is case-insensitive on the content-type', () => {
		expect(isDedupBufferable(resp({ 'content-type': 'Text/Event-Stream' }))).toBe(false);
	});

	it('buffers a normal rendered page even WITHOUT a content-length (the SvelteKit case)', () => {
		// SvelteKit dynamically-rendered pages carry no content-length; they must
		// still be shareable, or dedup becomes a no-op for its primary workload
		// (the thundering herd of identical anonymous GETs).
		expect(isDedupBufferable(resp({ 'content-type': 'text/html; charset=utf-8' }))).toBe(true);
		expect(isDedupBufferable(resp({ 'content-type': 'text/html', 'content-length': '4096' }))).toBe(true);
	});

	it('buffers other finite body types (json, plain text, or no content-type)', () => {
		expect(isDedupBufferable(resp({ 'content-type': 'application/json' }))).toBe(true);
		expect(isDedupBufferable(resp({ 'content-type': 'text/plain' }))).toBe(true);
		expect(isDedupBufferable(resp({}))).toBe(true);
	});
});
