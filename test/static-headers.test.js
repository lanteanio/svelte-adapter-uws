import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { parseAst } from 'rollup/parseAst';
import adapter from '../index.js';
import {
	mergeStaticHeaders,
	normalizeStaticHeaders,
	RESERVED_STATIC_HEADER_KEYS
} from '../files/static-headers.js';

function baseHeaders() {
	return /** @type {[string,string][]} */ ([
		['x-content-type-options', 'nosniff'],
		['vary', 'Accept-Encoding'],
		['accept-ranges', 'bytes'],
		['cache-control', 'no-cache'],
		['etag', 'W/"abc-123"']
	]);
}

describe('mergeStaticHeaders (runtime)', () => {
	it('returns the base array unchanged when no staticHeaders are configured', () => {
		const base = baseHeaders();
		expect(mergeStaticHeaders(base, null)).toBe(base);
		expect(mergeStaticHeaders(base, undefined)).toBe(base);
	});

	it('appends new app headers (CSP, HSTS, X-Frame-Options, ...)', () => {
		const merged = mergeStaticHeaders(baseHeaders(), {
			'content-security-policy': "default-src 'self'",
			'strict-transport-security': 'max-age=63072000',
			'x-frame-options': 'DENY'
		});
		const map = Object.fromEntries(merged);
		expect(map['content-security-policy']).toBe("default-src 'self'");
		expect(map['strict-transport-security']).toBe('max-age=63072000');
		expect(map['x-frame-options']).toBe('DENY');
	});

	it('lowercases keys', () => {
		const merged = mergeStaticHeaders(baseHeaders(), { 'X-Frame-Options': 'SAMEORIGIN' });
		expect(merged.some((t) => t[0] === 'x-frame-options' && t[1] === 'SAMEORIGIN')).toBe(true);
		expect(merged.some((t) => t[0] === 'X-Frame-Options')).toBe(false);
	});

	it('replaces an existing non-reserved header in place (user intent wins, no duplicate)', () => {
		const merged = mergeStaticHeaders(baseHeaders(), { 'X-Content-Type-Options': 'custom' });
		const hits = merged.filter((t) => t[0] === 'x-content-type-options');
		expect(hits).toHaveLength(1);
		expect(hits[0][1]).toBe('custom');
	});

	it('never overrides reserved transfer/caching headers', () => {
		const merged = mergeStaticHeaders(baseHeaders(), {
			'content-type': 'text/evil',
			'content-encoding': 'identity',
			'Transfer-Encoding': 'chunked',
			etag: 'W/"forged"',
			'cache-control': 'no-store',
			vary: 'Cookie',
			'accept-ranges': 'none'
		});
		const map = Object.fromEntries(merged);
		expect(map['cache-control']).toBe('no-cache'); // base preserved
		expect(map['vary']).toBe('Accept-Encoding'); // base preserved
		expect(map['accept-ranges']).toBe('bytes');
		expect(map['etag']).toBe('W/"abc-123"');
		expect(merged.some((t) => t[0] === 'content-type')).toBe(false);
		expect(merged.some((t) => t[0] === 'content-encoding')).toBe(false);
		expect(merged.some((t) => t[0] === 'transfer-encoding')).toBe(false);
	});

	it('does not mutate the input base array', () => {
		const base = baseHeaders();
		const snapshot = JSON.parse(JSON.stringify(base));
		mergeStaticHeaders(base, { 'x-frame-options': 'DENY', 'x-content-type-options': 'off' });
		expect(base).toEqual(snapshot);
	});
});

describe('normalizeStaticHeaders (build)', () => {
	it('returns null for null/undefined input', () => {
		expect(normalizeStaticHeaders(undefined)).toEqual({ headers: null, dropped: [] });
		expect(normalizeStaticHeaders(null)).toEqual({ headers: null, dropped: [] });
	});

	it('lowercases keys and keeps string values', () => {
		const { headers, dropped } = normalizeStaticHeaders({
			'X-Frame-Options': 'DENY',
			'Referrer-Policy': 'strict-origin-when-cross-origin'
		});
		expect(headers).toEqual({
			'x-frame-options': 'DENY',
			'referrer-policy': 'strict-origin-when-cross-origin'
		});
		expect(dropped).toEqual([]);
	});

	it('strips reserved keys and reports them in `dropped`', () => {
		const { headers, dropped } = normalizeStaticHeaders({
			'x-frame-options': 'DENY',
			'Cache-Control': 'no-store',
			'content-type': 'text/plain'
		});
		expect(headers).toEqual({ 'x-frame-options': 'DENY' });
		expect(dropped.sort()).toEqual(['cache-control', 'content-type']);
	});

	it('returns null headers when only reserved keys were supplied', () => {
		const { headers, dropped } = normalizeStaticHeaders({ etag: 'W/"x"' });
		expect(headers).toBeNull();
		expect(dropped).toEqual(['etag']);
	});

	it('rejects inputs that are not header records', () => {
		expect(() => normalizeStaticHeaders('x-frame-options: DENY')).toThrow(/must be a plain object/);
		expect(() => normalizeStaticHeaders([['x', 'y']])).toThrow(/must be a plain object/);
		expect(() => normalizeStaticHeaders(new Map([['x', 'y']]))).toThrow(/must be a plain object/);
		expect(() => normalizeStaticHeaders(new Headers({ x: 'y' }))).toThrow(/must be a plain object/);
		class Policy { constructor() { this['x-frame-options'] = 'DENY'; } }
		expect(() => normalizeStaticHeaders(new Policy())).toThrow(/must be a plain object/);
		expect(normalizeStaticHeaders(Object.assign(Object.create(null), { x: 'y' })).headers).toEqual({ x: 'y' });
	});

	it('throws on a non-string header value', () => {
		expect(() => normalizeStaticHeaders({ 'x-frame-options': 123 })).toThrow(/must be a string/);
		expect(() => normalizeStaticHeaders({ csp: { nested: true } })).toThrow(/must be a string/);
	});

	it('every reserved key is rejected by the normalizer', () => {
		for (const key of RESERVED_STATIC_HEADER_KEYS) {
			const { headers, dropped } = normalizeStaticHeaders({ [key]: 'x' });
			expect(headers).toBeNull();
			expect(dropped).toEqual([key]);
		}
	});
});

describe('normalizeStaticHeaders refuses header-splitting input', () => {
	it('refuses a value carrying any byte a header value may not hold', () => {
		for (const evil of [
			'DENY\r\nx-injected: 1',
			'DENY\nx-injected: 1',
			'DENY\rx-injected: 1',
			'DENY\0',
			'\r\n\r\n<html>owned</html>',
			'DENY\u000bx',
			'DENY\u000cx',
			'DENY\u007fx'
		]) {
			expect(
				() => normalizeStaticHeaders({ 'x-frame-options': evil }),
				JSON.stringify(evil)
			).toThrow(/byte a header value may not carry/);
		}
	});

	it('names a character that no header value can carry', () => {
		expect(() => normalizeStaticHeaders({ 'x-owner': 'Zo\u00eb' })).not.toThrow();
		expect(() => normalizeStaticHeaders({ 'x-owner': 'a \u2013 b' }))
			.toThrow(/contains "\u2013"\. A header value only carries characters up to U\+00FF/);
	});

	it('refuses a name that is not an RFC 9110 token', () => {
		for (const evil of [
			'x-bad\r\nx-injected', 'x bad', 'x:bad', 'x"bad', 'x\0bad', '',
			'x,bad', 'x;bad', 'x=bad', 'x(bad)', 'x/bad', 'x\\bad', 'x{bad}', 'x[bad]', 'x@bad', 'x?bad', 'x<bad>'
		]) {
			expect(
				() => normalizeStaticHeaders({ [evil]: 'v' }),
				JSON.stringify(evil)
			).toThrow(/valid HTTP field name/);
		}
	});

	it('keeps a configured __proto__ instead of dropping it into the prototype', () => {
		const out = normalizeStaticHeaders({ ['__proto__']: 'x', 'x-real': 'v' });
		expect(Object.keys(out.headers).sort()).toEqual(['__proto__', 'x-real']);
		expect(out.headers['__proto__'], 'a configured header was silently swallowed').toBe('x');
	});

	it('validates the name the operator wrote, not its lowercased form', () => {
		expect(() => normalizeStaticHeaders({ 'K-foo': 'v' })).toThrow(/valid HTTP field name/);
	});

	it('still takes every name the grammar allows', () => {
		const ok = normalizeStaticHeaders({
			'x-frame-options': 'DENY',
			"x-weird!#$%&'*+.^_`|~-name": 'v',
			'X-Upper-Case': 'v'
		});
		expect(ok.headers['x-frame-options']).toBe('DENY');
		expect(ok.headers["x-weird!#$%&'*+.^_`|~-name"]).toBe('v');
		expect(ok.headers['x-upper-case'], 'names are lowercased as before').toBe('v');
	});

	it('refuses before the reserved-key drop, so a reserved name cannot smuggle bytes', () => {
		expect(() => normalizeStaticHeaders({ 'content-length': '0\r\nx-injected: 1' }))
			.toThrow(/byte a header value may not carry/);
	});
});

describe('the build serves the validated headers, not the raw option', () => {
	const indexSource = readFileSync(new URL('../index.js', import.meta.url), 'utf8');

	it('feeds the STATIC_HEADERS placeholder from the normalized result', () => {
		const line = indexSource.split('\n').find((l) => l.includes('STATIC_HEADERS:'));
		expect(line, 'the STATIC_HEADERS placeholder moved').toBeTypeOf('string');
		expect(line).toContain('staticHeadersResult.headers');
		expect(line, 'the raw option must never reach the placeholder').not.toContain('opts.staticHeaders');
	});

	it('normalizes before anything is written', () => {
		const normalizeAt = indexSource.indexOf('normalizeStaticHeaders(opts.staticHeaders)');
		const placeholderAt = indexSource.indexOf('STATIC_HEADERS:');
		expect(normalizeAt, 'normalizeStaticHeaders call moved').toBeGreaterThan(-1);
		expect(placeholderAt).toBeGreaterThan(normalizeAt);
	});
});


it('refuses invalid configured headers while constructing the actual adapter', () => {
	expect(() => adapter({ staticHeaders: { 'bad name': 'value' } })).toThrow(/valid HTTP field name/);
	expect(() => adapter({ staticHeaders: { 'x-invalid': 'bad\r\nvalue' } })).toThrow(/byte a header value may not carry/);
	expect(() => adapter({ staticHeaders: { 'Transfer-Encoding': 'bad\nvalue' } })).toThrow(/byte a header value may not carry/);
});

function generatedStaticHeaderRuntime(source, template, headers, override) {
	const ast = parseAst(source);
	let replacement;
	function visit(node) {
		if (!node || typeof node !== 'object') return;
		if (node.type === 'CallExpression' && node.callee.type === 'MemberExpression' && node.callee.object.name === 'builder' && node.callee.property.name === 'copy') {
			const options = node.arguments[2];
			const replace = options?.properties?.find(property => property.key.name === 'replace')?.value;
			const value = replace?.properties?.find(property => property.key.name === 'STATIC_HEADERS')?.value;
			if (value) {
				if (replacement) throw new Error('More than one static header replacement');
				replacement = value;
			}
		}
		for (const value of Object.values(node)) {
			if (Array.isArray(value)) for (const child of value) visit(child);
			else if (value && typeof value === 'object') visit(value);
		}
	}
	visit(ast);
	expect(replacement, 'The runtime copy must inject the normalized static headers').toBeTruthy();
	const expression = override ?? source.slice(replacement.start, replacement.end);
	const injected = new Function('staticHeadersResult', 'return (' + expression + ');')({ headers });
	const generated = template.replace(/\bSTATIC_HEADERS\b/g, () => injected);
	const runtime = parseAst(generated);
	const configured = [];
	function findCache(node) {
		if (!node || typeof node !== 'object') return;
		if (node.type === 'CallExpression' && node.callee.name === 'cacheDir') {
			const value = node.arguments[3];
			configured.push(new Function('return (' + generated.slice(value.start, value.end) + ');')());
		}
		for (const value of Object.values(node)) {
			if (Array.isArray(value)) for (const child of value) findCache(child);
			else if (value && typeof value === 'object') findCache(value);
		}
	}
	findCache(runtime);
	expect(configured, 'Both static and prerendered files must use the generated value').toHaveLength(2);
	return configured;
}

it('preserves own header keys and comment delimiters in the complete generated handler', () => {
	const source = readFileSync(new URL('../index.js', import.meta.url), 'utf8');
	const template = readFileSync(new URL('../files/handler.js', import.meta.url), 'utf8');
	const headers = normalizeStaticHeaders({ ['__proto__']: 'kept', constructor: 'header-value', 'x-quotes': 'a"b\\c', 'x-test': '*/' }).headers;
	for (const configured of generatedStaticHeaderRuntime(source, template, headers)) {
		expect(Object.keys(configured).sort()).toEqual(['__proto__', 'constructor', 'x-quotes', 'x-test']);
		expect(Object.hasOwn(configured, '__proto__')).toBe(true);
		expect(configured['__proto__']).toBe('kept');
		expect(configured['x-quotes']).toBe('a"b\\c');
		expect(configured['x-test']).toBe('*/');
		expect(Object.getPrototypeOf(configured)).toBe(Object.prototype);
	}
	// Object literals parse, but their special __proto__ syntax swallows the own key.
	const literalHeaders = normalizeStaticHeaders({ ['__proto__']: 'kept' }).headers;
	const literal = generatedStaticHeaderRuntime(source, template, literalHeaders, 'JSON.stringify(staticHeadersResult.headers)');
	for (const configured of literal) expect(Object.hasOwn(configured, '__proto__')).toBe(false);
	// An unescaped slash terminates the template's global comment before JavaScript parses.
	expect(() => generatedStaticHeaderRuntime(source, template, headers,
		'\x60JSON.parse(\x24{JSON.stringify(JSON.stringify(staticHeadersResult.headers))})\x60'
	)).toThrow();
	expect(generatedStaticHeaderRuntime(source, template, null)).toEqual([null, null]);
});
