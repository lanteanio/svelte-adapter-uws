import { describe, expect, it } from 'vitest';
import adapter from '../src/index.js';
import { serializeRuntimeLiteral } from '../src/build-config.js';
import { normalizeBodyLimits, requestBodyLimit } from '../src/runtime/utils/body-limits.js';

const rules = normalizeBodyLimits([
	{ path: '/base/avatar', bytes: 30 },
	{ path: '/base/admin', prefix: true, bytes: 50, methods: ['POST', 'PUT'] },
	{ path: '/base/admin/media', bytes: 100 }
]);
describe('transport body budget rules', () => {
	it.each(['/base/avatar', '/base/avatar/', '/base/%61vatar?x=1', '/base/x/../avatar', '/base//avatar'])(
		'normalizes %s without escaping the small route budget', path => {
			expect(requestBodyLimit(rules, 'POST', path, 200)).toBe(30);
		});
	it.each(['//base/avatar', String.raw`/\base/avatar`, '//base//avatar/', String.raw`/\/base/avatar`])(
		'reads a leading %s as part of the path, never as an authority', path => {
			expect(requestBodyLimit(rules, 'POST', path, 200)).toBe(30);
			expect(requestBodyLimit(rules, 'POST', path.replace('avatar', 'admin/x'), 200)).toBe(50);
		});
	it('serializes rules so the build can place them inside a block comment', () => {
		const odd = normalizeBodyLimits([{ path: '/a*/b', bytes: 1 }, { path: '/c/*/d', prefix: true, bytes: 2 }]);
		const text = serializeRuntimeLiteral(odd);
		// The substitution reaches the placeholder in the comment as well.
		expect(new Function(`/* global ${text} */ return ${text};`)()).toEqual(odd);
	});
	it('takes the minimum of every match and the process ceiling', () => {
		expect(requestBodyLimit(rules, 'POST', '/base/admin/media', 200)).toBe(50);
		expect(requestBodyLimit(rules, 'POST', '/base/admin/media', 20)).toBe(20);
		expect(requestBodyLimit(rules, 'PATCH', '/base/admin/media', 200)).toBe(100);
		expect(requestBodyLimit(rules, 'POST', '/base/administrator', 200)).toBe(200);
		expect(requestBodyLimit(rules, 'POST', '/avatar', 200)).toBe(200);
		expect(requestBodyLimit(rules, 'POST', '/%broken', 200)).toBe(0);
	});
	it.each([null, {}, [{ path: '/x', bytes: Infinity }], [{ path: '/x', bytes: -1 }],
		[{ path: '/x', bytes: 1.5 }], [{ path: '/x', bytes: 1, methods: [] }],
		[{ path: '/x', bytes: 1, methods: ['post'] }], [{ path: '/x', bytes: 1, prefix: 'yes' }],
		[{ path: '/x?query', bytes: 1 }], [{ path: '/x/../y', bytes: 1 }], [{ path: '/x', bytes: 1, extra: true }]])(
		'refuses invalid policy at adapter construction: %j', value => {
			expect(() => adapter({ bodyLimits: value })).toThrow(/bodyLimits/);
		});
	// The transport never reads a GET or HEAD body, so such a rule could never
	// apply; a rule naming either beside other methods is refused as well.
	it.each([[['GET']], [['HEAD']], [['POST', 'GET']], [['PUT', 'HEAD']]])('refuses a rule for methods %j', methods => {
		expect(() => normalizeBodyLimits([{ path: '/x', bytes: 1, methods }])).toThrow('bodyLimits.methods cannot name GET or HEAD');
		expect(() => adapter({ bodyLimits: [{ path: '/x', bytes: 1, methods }] })).toThrow('bodyLimits.methods cannot name GET or HEAD');
	});
});
