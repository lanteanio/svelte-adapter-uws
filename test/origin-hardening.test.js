import { describe, it, expect } from 'vitest';
import {
	isOriginAllowed,
	isAuthOriginAccepted,
	canonicalizeAllowedOrigins
} from '../src/runtime/utils/origin.js';

describe('canonicalizeAllowedOrigins', () => {
	it('returns non-array policies unchanged', () => {
		expect(canonicalizeAllowedOrigins('*')).toBe('*');
		expect(canonicalizeAllowedOrigins('same-origin')).toBe('same-origin');
	});

	it('normalizes scheme case, host case, and default ports for http(s) origins', () => {
		expect(canonicalizeAllowedOrigins([
			'HTTPS://EXAMPLE.COM',
			'https://App.Example.COM:443',
			'HTTP://LOCALHOST:80',
			'https://Example.COM:8443',
			'http://[2001:DB8::1]:80',
			'http://[::1]:5173',
			'https://example.com/',
			'https://example.com:443/'
		])).toEqual([
			'https://example.com',
			'https://app.example.com',
			'http://localhost',
			'https://example.com:8443',
			'http://[2001:db8::1]',
			'http://[::1]:5173',
			'https://example.com',
			'https://example.com'
		]);
	});

	it('preserves non-http(s), custom-scheme, invalid, and path/userinfo entries verbatim', () => {
		const entries = [
			'capacitor://localhost',
			'chrome-extension://abcdef',
			'not-a-url',
			'https://example.com/subpath',
			'https://user:pass@example.com',
			'https://example.com?q=1',
			'https://example.com?',
			'https://example.com/?',
			'https://example.com#frag',
			'https://example.com#',
			'https://example.com/#',
			'https://@example.com',
			'blob:https://example.com/1234'
		];
		expect(canonicalizeAllowedOrigins(entries)).toEqual(entries);
	});

	it('preserves malformed dot-segment, backslash, missing-slash, empty-port, whitespace, and control-char entries verbatim', () => {
		const malformed = [
			'https://example.com/.',
			'https://example.com/..',
			'https://example.com/./',
			'https://example.com/../',
			'https://example.com/a/..',
			'https://example.com/%2e',
			'https://example.com//',
			'https://example.com\\',
			'https:\\\\example.com',
			'https:example.com',
			'https:/example.com',
			'https:///example.com',
			'https://example.com:',
			'https://example.com:/',
			'http://[::1]:',
			' https://example.com',
			'https://example.com ',
			'https://example.com\r\n',
			'https://exa\tmple.com',
			'ht\ttps://example.com',
			'\x00https://example.com',
			'https://example.com\x1f',
			'https://example.com\x7f'
		];
		expect(canonicalizeAllowedOrigins(malformed)).toEqual(malformed);
	});
});

describe('isOriginAllowed hardening', () => {
	const baseCtx = { isTls: false, hasUpgradeHook: false };

	describe('case-insensitive Host and PROTOCOL_HEADER matching', () => {
		it('accepts uppercase Host header in same-origin mode', () => {
			const ctx = { ...baseCtx, allowedOrigins: 'same-origin', isTls: true };
			expect(isOriginAllowed('https://example.com', { host: 'EXAMPLE.COM' }, ctx)).toBe(true);
			expect(isOriginAllowed('https://example.com', { host: 'EXAMPLE.COM:443' }, ctx)).toBe(true);
			expect(isOriginAllowed('https://example.com:8443', { host: 'Example.Com:8443' }, ctx)).toBe(true);
			expect(isOriginAllowed('https://[2001:db8::1]', { host: '[2001:DB8::1]' }, ctx)).toBe(true);
		});

		it('accepts uppercase HOST_HEADER and PROTOCOL_HEADER values when peer is trusted', () => {
			const ctx = {
				...baseCtx,
				allowedOrigins: 'same-origin',
				hostHeader: 'x-forwarded-host',
				protocolHeader: 'x-forwarded-proto',
				portHeader: 'x-forwarded-port',
				directPeerTrusted: true,
				isTls: false
			};
			expect(isOriginAllowed('https://example.com', {
				host: 'internal:3000',
				'x-forwarded-host': 'EXAMPLE.COM',
				'x-forwarded-proto': 'HTTPS',
				'x-forwarded-port': '443'
			}, ctx)).toBe(true);
			expect(isOriginAllowed('http://example.com', {
				host: 'internal:3000',
				'x-forwarded-host': 'EXAMPLE.COM',
				'x-forwarded-proto': 'HTTP',
				'x-forwarded-port': '80'
			}, ctx)).toBe(true);
		});

		it('rejects non-http(s) PROTOCOL_HEADER values', () => {
			const ctx = {
				...baseCtx,
				allowedOrigins: 'same-origin',
				protocolHeader: 'x-forwarded-proto',
				isTls: false
			};
			expect(isOriginAllowed('javascript://example.com', {
				host: 'example.com',
				'x-forwarded-proto': 'javascript'
			}, ctx)).toBe(false);
			expect(isOriginAllowed('http://example.com', {
				host: 'example.com',
				'x-forwarded-proto': 'ftp'
			}, ctx)).toBe(false);
		});
	});

	describe('exact serialized http(s) Origin validation', () => {
		const sameOriginCtx = { ...baseCtx, allowedOrigins: 'same-origin', isTls: true };
		const pinnedCtx = { ...baseCtx, allowedOrigins: 'same-origin', pinnedOrigin: 'https://example.com' };

		it.each([
			'blob:https://example.com/550e8400-e29b-41d4-a716-446655440000',
			'file:///etc/passwd',
			'ws://example.com',
			'wss://example.com',
			'https://user:pass@example.com',
			'https://evil.com@example.com',
			'https://example.com/',
			'https://example.com/.',
			'https://example.com/..',
			'https://example.com/./',
			'https://example.com/path',
			'https://example.com\\',
			'https:example.com',
			'https://example.com?query=1',
			'https://example.com#hash',
			'https://example.com:443',
			' https://example.com',
			'https://example.com ',
			'https://example.com\r\n',
			'https://exa\tmple.com',
			'\x00https://example.com',
			'https://example.com\x1f',
			'https://example.com\x7f',
			'HTTPS://EXAMPLE.COM',
			'null'
		])('rejects non-serialized or non-http(s) Origin %j in both same-origin and pinnedOrigin modes', (badOrigin) => {
			expect(isOriginAllowed(badOrigin, { host: 'example.com' }, sameOriginCtx)).toBe(false);
			expect(isOriginAllowed(badOrigin, { host: 'example.com' }, pinnedCtx)).toBe(false);
		});

		it('rejects a non-http(s) pinnedOrigin', () => {
			const badPin = { ...baseCtx, allowedOrigins: 'same-origin', pinnedOrigin: 'blob:https://example.com/1234' };
			expect(isOriginAllowed('https://example.com', { host: 'example.com' }, badPin)).toBe(false);
		});
	});

	describe('array allowlist canonicalization', () => {
		it('matches canonical browser Origin against un-canonicalized ad-hoc entries', () => {
			const ctx = {
				...baseCtx,
				allowedOrigins: ['HTTPS://APP.EXAMPLE.COM:443', 'HTTP://LOCAL.EXAMPLE:80']
			};
			expect(isOriginAllowed('https://app.example.com', { host: 'api.example.com' }, ctx)).toBe(true);
			expect(isOriginAllowed('http://local.example', { host: 'api.example.com' }, ctx)).toBe(true);
			expect(isOriginAllowed('https://app.example.com:443', { host: 'api.example.com' }, ctx)).toBe(false);
			expect(isOriginAllowed('https://app.example.com/', { host: 'api.example.com' }, ctx)).toBe(false);
			expect(isOriginAllowed('blob:https://app.example.com/uuid', { host: 'api.example.com' }, ctx)).toBe(false);
		});

		it('preserves custom non-browser allowlist entries without crashing', () => {
			const ctx = {
				...baseCtx,
				allowedOrigins: ['capacitor://localhost', 'custom-client']
			};
			expect(isOriginAllowed('capacitor://localhost', { host: 'api.example.com' }, ctx)).toBe(true);
			expect(isOriginAllowed('custom-client', { host: 'api.example.com' }, ctx)).toBe(true);
			expect(isOriginAllowed('other-client', { host: 'api.example.com' }, ctx)).toBe(false);
		});

		it('does not widen malformed allowlist entries with dot segments or ASCII controls to match a real origin', () => {
			const ctx = {
				...baseCtx,
				allowedOrigins: [
					'https://example.com/.',
					'https://example.com/..',
					'https://example.com/./',
					'https://example.com\\',
					'https:example.com',
					' https://example.com',
					'https://example.com\r\n',
					'https://exa\tmple.com',
					'\x00https://example.com',
					'https://example.com\x1f',
					'https://example.com\x7f'
				]
			};
			expect(isOriginAllowed('https://example.com', { host: 'api.example.com' }, ctx)).toBe(false);
		});
	});

	describe('directPeerTrusted gating on proxy headers', () => {
		const proxyCtx = {
			...baseCtx,
			allowedOrigins: 'same-origin',
			hostHeader: 'x-forwarded-host',
			protocolHeader: 'x-forwarded-proto',
			portHeader: 'x-forwarded-port',
			isTls: false
		};

		it('ignores HOST_HEADER, PROTOCOL_HEADER, and PORT_HEADER when directPeerTrusted is false', () => {
			const headers = {
				host: 'app.internal:3000',
				'x-forwarded-host': 'evil.example',
				'x-forwarded-proto': 'https',
				'x-forwarded-port': '8443'
			};
			expect(isOriginAllowed('https://evil.example:8443', headers, { ...proxyCtx, directPeerTrusted: false })).toBe(false);
			expect(isOriginAllowed('http://app.internal:3000', headers, { ...proxyCtx, directPeerTrusted: false })).toBe(true);
		});

		it('honors proxy headers when directPeerTrusted is true or omitted', () => {
			const headers = {
				host: 'app.internal:3000',
				'x-forwarded-host': 'public.example',
				'x-forwarded-proto': 'https',
				'x-forwarded-port': '8443'
			};
			expect(isOriginAllowed('https://public.example:8443', headers, { ...proxyCtx, directPeerTrusted: true })).toBe(true);
			expect(isOriginAllowed('https://public.example:8443', headers, proxyCtx)).toBe(true);
		});

		it('still enforces operator-configured pinnedOrigin even when directPeerTrusted is false', () => {
			const headers = {
				host: 'app.internal:3000',
				'x-forwarded-host': 'evil.example'
			};
			const ctx = { ...proxyCtx, directPeerTrusted: false, pinnedOrigin: 'https://pinned.example' };
			expect(isOriginAllowed('https://pinned.example', headers, ctx)).toBe(true);
			expect(isOriginAllowed('http://app.internal:3000', headers, ctx)).toBe(false);
		});
	});
});

describe('isAuthOriginAccepted hardening', () => {
	const baseCtx = {
		allowedOrigins: 'same-origin',
		isTls: false,
		hasUpgradeHook: false
	};

	it('rejects disallowed Origin even when x-requested-with: XMLHttpRequest is present', () => {
		expect(isAuthOriginAccepted({
			host: 'app.example',
			origin: 'https://evil.example',
			'x-requested-with': 'XMLHttpRequest'
		}, baseCtx)).toBe(false);
		expect(isAuthOriginAccepted({
			host: 'app.example',
			origin: 'null',
			'x-requested-with': 'XMLHttpRequest'
		}, baseCtx)).toBe(false);
		expect(isAuthOriginAccepted({
			host: 'app.example',
			origin: '',
			'x-requested-with': 'XMLHttpRequest'
		}, baseCtx)).toBe(false);
	});

	it('rejects disallowed Origin even when Sec-Fetch-Site: same-origin is present', () => {
		expect(isAuthOriginAccepted({
			host: 'app.example',
			origin: 'https://evil.example',
			'sec-fetch-site': 'same-origin'
		}, baseCtx)).toBe(false);
	});

	it('rejects Sec-Fetch-Site: cross-site immediately even with x-requested-with or matching Origin', () => {
		for (const sfs of ['cross-site', 'CROSS-SITE', ' cross-site ']) {
			expect(isAuthOriginAccepted({
				host: 'app.example',
				'sec-fetch-site': sfs,
				'x-requested-with': 'XMLHttpRequest'
			}, baseCtx), sfs).toBe(false);
			expect(isAuthOriginAccepted({
				host: 'app.example',
				origin: 'http://app.example',
				'sec-fetch-site': sfs,
				'x-requested-with': 'XMLHttpRequest'
			}, baseCtx), sfs).toBe(false);
		}
	});

	it('rejects Sec-Fetch-Site: same-site or none when Origin is absent even with x-requested-with', () => {
		expect(isAuthOriginAccepted({
			host: 'app.example',
			'sec-fetch-site': 'same-site',
			'x-requested-with': 'XMLHttpRequest'
		}, baseCtx)).toBe(false);
		expect(isAuthOriginAccepted({
			host: 'app.example',
			'sec-fetch-site': 'none',
			'x-requested-with': 'XMLHttpRequest'
		}, baseCtx)).toBe(false);
	});

	it('accepts a client without browser headers under the wildcard policy', () => {
		const headers = { host: 'app.example' };
		expect(isAuthOriginAccepted(headers, { ...baseCtx, allowedOrigins: '*' })).toBe(true);
		expect(isAuthOriginAccepted(headers, baseCtx)).toBe(false);
	});

	it('rejects cross-site requests even when the origin is explicitly allowed', () => {
		const origin = 'https://sub.app.example';
		const context = { ...baseCtx, allowedOrigins: [origin] };
		const headers = { host: 'app.example', origin };
		expect(isAuthOriginAccepted(headers, context)).toBe(true);
		expect(isAuthOriginAccepted({ ...headers, 'sec-fetch-site': 'cross-site' }, context)).toBe(false);
	});

	it('accepts Sec-Fetch-Site: same-site when Origin is present and explicitly allowlisted', () => {
		expect(isAuthOriginAccepted({
			host: 'app.example',
			origin: 'https://sub.app.example',
			'sec-fetch-site': 'same-site',
			'x-requested-with': 'XMLHttpRequest'
		}, {
			...baseCtx,
			allowedOrigins: ['HTTPS://SUB.APP.EXAMPLE:443']
		})).toBe(true);
	});

	it('accepts x-requested-with fallback when Origin and Sec-Fetch-Site are absent', () => {
		expect(isAuthOriginAccepted({
			host: 'app.example',
			'x-requested-with': ' XMLHttpRequest '
		}, baseCtx)).toBe(true);
	});

	it('accepts matching Origin with Sec-Fetch-Site: same-origin and x-requested-with', () => {
		expect(isAuthOriginAccepted({
			host: 'APP.EXAMPLE',
			origin: 'http://app.example',
			'sec-fetch-site': ' same-origin ',
			'x-requested-with': 'XMLHttpRequest'
		}, baseCtx)).toBe(true);
	});

	it('propagates directPeerTrusted: false so untrusted proxy headers cannot bypass auth origin check', () => {
		const ctx = {
			...baseCtx,
			hostHeader: 'x-forwarded-host',
			protocolHeader: 'x-forwarded-proto',
			portHeader: 'x-forwarded-port',
			directPeerTrusted: false
		};
		expect(isAuthOriginAccepted({
			host: 'app.internal:3000',
			'x-forwarded-host': 'evil.example',
			'x-forwarded-proto': 'https',
			origin: 'https://evil.example',
			'x-requested-with': 'XMLHttpRequest'
		}, ctx)).toBe(false);
		expect(isAuthOriginAccepted({
			host: 'app.internal:3000',
			'x-forwarded-host': 'evil.example',
			'x-forwarded-proto': 'https',
			origin: 'http://app.internal:3000'
		}, ctx)).toBe(true);
	});
});
