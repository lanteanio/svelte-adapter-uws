import { describe, it, expect } from 'vitest';
import { rateLimitKey, createSlidingWindowLimiter } from '../src/runtime/utils/rate-limiter.js';
import { addressScope, canonicalizeAddress, parseIpv4 } from '../src/runtime/utils/address.js';
import { createTrustedProxyMatcher, createClientIpResolver } from '../src/runtime/utils/trusted-proxies.js';

const KEY_LEN = 128;
const key = (ip) => rateLimitKey(ip, KEY_LEN);

function newLimiter(maxPerWindow = 4) {
	return createSlidingWindowLimiter({
		maxPerWindow,
		windowMs: 10_000,
		maxEntries: 1000,
		evictionSample: 16,
		maxKeyLen: KEY_LEN
	});
}

describe('a dotted quad', () => {
	it.each([['0.0.0.0', 0], ['1.2.3.4', 0x01020304], ['10.0.100.9', 0x0a006409], ['127.0.0.1', 0x7f000001], ['255.255.255.255', 0xffffffff]])('%s is an address in its only spelling', (text, number) => {
		expect(parseIpv4(text)).toBe(number);
		expect(canonicalizeAddress(text)).toBe(text);
		expect(canonicalizeAddress(' ' + text + '\n')).toBe(text);
	});

	it.each(['', '1', '1.2.3', '1.2.3.', '.1.2.3', '1..2.3', '1.2.3.4.5', '1.2.3.4.', '256.1.1.1', '1.1.1.256', '1.1.1.1000', '01.2.3.4', '1.2.3.00', '1.2.3.4a', '1.2.3.-4', '+1.2.3.4', '1e1.2.3.4', '0x1.2.3.4', '1.2.3.\u0664', ' 1.2.3.4', '1.2.3.4\n'])('%j is none', (text) => {
		expect(parseIpv4(text)).toBe(null);
	});
});

describe('rate-limiter ephemeral-port bypass prevention', () => {
	it('strips brackets and ephemeral ports on every non-folded IPv6 branch', () => {
		// Loopback & zero /64
		expect(key('[::1]:54321')).toBe('::1');
		expect(key('[::1]:54322')).toBe('::1');
		expect(key('[0000:0000:0000:0000:0000:0000:0000:0001]:65535')).toBe('::1');
		expect(key('[::]:12345')).toBe('::');
		expect(key('[0:0:0:0:1:2:3:4]:40001')).toBe('::1:2:3:4');
		expect(key('[0:0:0:0:1:2:3:4]:40002')).toBe('::1:2:3:4');

		// NAT64 (64:ff9b::/32)
		expect(key('[64:ff9b::198.51.100.7]:41001')).toBe('64:ff9b::c633:6407');
		expect(key('[64:ff9b::198.51.100.7]:41002')).toBe('64:ff9b::c633:6407');
		expect(key('64:ff9b::198.51.100.7')).toBe('64:ff9b::c633:6407');
		expect(key('0064:ff9b:0000:0000:0000:0000:c633:6407')).toBe('64:ff9b::c633:6407');
		expect(key('[64:ff9b:1:0:0:0:8.8.8.8]:41001')).toBe('64:ff9b:1::808:808');
		expect(key('[64:ff9b:1:0:0:0:8.8.8.8]:41002')).toBe('64:ff9b:1::808:808');

		// Teredo (2001:0::/32)
		expect(key('[2001:0:53aa:64c:1c:2b0f:3f57:fefd]:42001')).toBe('2001:0:53aa:64c:1c:2b0f:3f57:fefd');
		expect(key('[2001:0000:53aa:064c:001c:2b0f:3f57:fefd]:42002')).toBe('2001:0:53aa:64c:1c:2b0f:3f57:fefd');

		// Link-local (fe80::/10)
		expect(key('[fe80::1]:43001')).toBe('fe80::1');
		expect(key('[fe80::1]:43002')).toBe('fe80::1');
		expect(key('[fe80:0000:0000:0000:0000:0000:0000:0001]:43003')).toBe('fe80::1');
		expect(key('[febf::1]:43001')).toBe('febf::1');
		expect(key('[febf::1]:43002')).toBe('febf::1');
	});

	it('strips ephemeral ports from zone-qualified IPv6 without folding into global /64', () => {
		expect(key('[fe80::1%eth0]:54321')).toBe('fe80::1%eth0');
		expect(key('[fe80::1%eth0]:54322')).toBe('fe80::1%eth0');
		expect(key('fe80::1%eth0')).toBe('fe80::1%eth0');
		expect(key('fe80:0000:0000:0000:0000:0000:0000:0001%eth0')).toBe('fe80::1%eth0');
		expect(key('[fe80::1%eth0]:54321')).not.toBe(key('[fe80::1%eth1]:54321'));

		// Zone-qualified global unicast strips port and stays out of the /64 bucket
		expect(key('[2001:db8:1:2::1%eth0]:54321')).toBe('2001:db8:1:2::1%eth0');
		expect(key('[2001:db8:1:2::1%eth0]:54322')).toBe('2001:db8:1:2::1%eth0');
		expect(key('[2001:db8:1:2::1%eth0]:54321')).not.toBe(key('2001:db8:1:2::1'));
	});

	it.each([
		['loopback', (p) => `[::1]:${p}`],
		['zero-prefix', (p) => `[0:0:0:0:1:2:3:4]:${p}`],
		['ipv4-mapped', (p) => `[::ffff:203.0.113.7]:${p}`],
		['ipv4-mapped-hex', (p) => `[::ffff:cb00:7107]:${p}`],
		['ipv4-mapped-expanded', (p) => `[0000:0000:0000:0000:0000:ffff:cb00:7107]:${p}`],
		['nat64', (p) => `[64:ff9b::198.51.100.7]:${p}`],
		['teredo', (p) => `[2001:0:53aa:64c:1c:2b0f:3f57:fefd]:${p}`],
		['link-local', (p) => `[fe80::1]:${p}`],
		['link-local-zone', (p) => `[fe80::1%eth0]:${p}`]
	])('meters rotating ephemeral ports as a single bucket for %s', (_label, makeAddr) => {
		const limiter = newLimiter(5);
		let admitted = 0;
		for (let i = 0; i < 30; i++) {
			if (!limiter.exceeded(makeAddr(10_000 + i), 1000)) admitted++;
		}
		expect(admitted).toBe(5);
		expect(limiter.map.size).toBe(1);
	});

	it('keeps distinct clients apart inside shared non-folded prefixes', () => {
		expect(key('[64:ff9b::198.51.100.7]:443')).not.toBe(key('[64:ff9b::203.0.113.9]:443'));
		expect(key('[2001:0:53aa:64c:1c:2b0f:3f57:fefd]:443')).not.toBe(key('[2001:0:53aa:64c:28dd:1d2c:3f57:fe01]:443'));
		expect(key('[fe80::1]:443')).not.toBe(key('[fe80::2]:443'));
		expect(key('[::ffff:1.2.3.4]:443')).not.toBe(key('[::ffff:1.2.3.5]:443'));
	});

	it('never strips invalid ports, malformed brackets, or zone-qualified IPv4-mapped literals', () => {
		expect(key('[::1]:65536')).toBe('[::1]:65536');
		expect(key('[::1]:abc')).toBe('[::1]:abc');
		expect(key('[::1]extra')).toBe('[::1]extra');
		expect(key('[::ffff:1.2.3.4%eth0]:443')).toBe('[::ffff:1.2.3.4%eth0]:443');
		expect(key('[1.2.3.4]:443')).toBe('[1.2.3.4]:443');
	});
});

describe('4-way IPv4-mapped IPv6 and expanded IPv6 canonicalization', () => {
	const mappedFormsOf1234 = [
		'1.2.3.4',
		'1.2.3.4:54321',
		'::ffff:1.2.3.4',
		'::FFFF:1.2.3.4',
		'::ffff:0102:0304',
		'::ffff:102:304',
		'::FFFF:0102:0304',
		'0:0:0:0:0:ffff:1.2.3.4',
		'0000:0000:0000:0000:0000:ffff:0102:0304',
		'0000:0000:0000:0000:0000:FFFF:0102:0304',
		'[::ffff:1.2.3.4]',
		'[::ffff:1.2.3.4]:12345',
		'[::ffff:0102:0304]:12345',
		'[0000:0000:0000:0000:0000:ffff:0102:0304]:12345'
	];

	it('maps all IPv4-mapped IPv6 spellings to the same rate-limit bucket', () => {
		for (const form of mappedFormsOf1234) {
			expect(key(form), form).toBe('1.2.3.4');
		}
		const limiter = newLimiter(4);
		// One request from each of the 4 classic forms exhausts the single bucket.
		expect(limiter.exceeded('1.2.3.4', 1000)).toBe(false);
		expect(limiter.exceeded('::ffff:1.2.3.4', 1000)).toBe(false);
		expect(limiter.exceeded('::ffff:0102:0304', 1000)).toBe(false);
		expect(limiter.exceeded('0000:0000:0000:0000:0000:ffff:0102:0304', 1000)).toBe(false);
		// 5th request in any form is refused; only 1 bucket exists.
		expect(limiter.exceeded('[::ffff:1.2.3.4]:12345', 1000)).toBe(true);
		expect(limiter.map.size).toBe(1);
	});

	it('canonicalizes pure IPv6 loopback and expanded addresses into one bucket', () => {
		const loopbackForms = [
			'::1',
			'0:0:0:0:0:0:0:1',
			'0000:0000:0000:0000:0000:0000:0000:0001',
			'[::1]',
			'[::1]:443',
			'[0000:0000:0000:0000:0000:0000:0000:0001]:54321'
		];
		for (const form of loopbackForms) {
			expect(key(form), form).toBe('::1');
		}
		const limiter = newLimiter(2);
		expect(limiter.exceeded('::1', 1000)).toBe(false);
		expect(limiter.exceeded('0000:0000:0000:0000:0000:0000:0000:0001', 1000)).toBe(false);
		expect(limiter.exceeded('[::1]:12345', 1000)).toBe(true);
		expect(limiter.map.size).toBe(1);
	});

	it('canonicalizes all IPv4-mapped IPv6 and expanded IPv6 forms in trusted-proxies matcher and resolver', () => {
		const mExact = createTrustedProxyMatcher('1.2.3.4');
		const mCidr = createTrustedProxyMatcher('1.2.3.0/24');
		const mMapped = createTrustedProxyMatcher('0000:0000:0000:0000:0000:ffff:0102:0300/120');
		for (const form of mappedFormsOf1234) {
			expect(mExact.match(form), `exact ${form}`).toBe(true);
			expect(mCidr.match(form), `cidr ${form}`).toBe(true);
			expect(mMapped.match(form), `mapped-cidr ${form}`).toBe(true);
		}

		// Pure IPv6 loopback matcher matches both expanded and compressed forms
		const mLoop = createTrustedProxyMatcher('::1');
		const mLoopExpanded = createTrustedProxyMatcher('0000:0000:0000:0000:0000:0000:0000:0001');
		for (const form of ['::1', '0000:0000:0000:0000:0000:0000:0000:0001', '[::1]:443', '[0000:0000:0000:0000:0000:0000:0000:0001]:54321']) {
			expect(mLoop.match(form), `::1 matches ${form}`).toBe(true);
			expect(mLoopExpanded.match(form), `expanded ::1 matches ${form}`).toBe(true);
		}

		// Resolver canonicalizes across XFF, single-address header, and transport fallback
		const trusted = createTrustedProxyMatcher('10.0.0.0/8');
		const resolveXff = createClientIpResolver({ addressHeader: 'x-forwarded-for', xffDepth: 2, matcher: trusted });
		const resolveRealIp = createClientIpResolver({ addressHeader: 'x-real-ip', xffDepth: 1, matcher: trusted });
		const resolveDirect = createClientIpResolver({ addressHeader: '', xffDepth: 1, matcher: null });

		for (const form of mappedFormsOf1234) {
			expect(resolveXff('10.0.0.1', { 'x-forwarded-for': `${form}, 10.0.0.2` }), `xff ${form}`).toBe('1.2.3.4');
			expect(resolveRealIp('10.0.0.1', { 'x-real-ip': form }), `x-real-ip ${form}`).toBe('1.2.3.4');
			expect(resolveDirect(form, {}), `direct ${form}`).toBe('1.2.3.4');
		}

		// Expanded IPv6 loopback and global unicast canonicalize cleanly through resolver
		expect(resolveXff('10.0.0.1', { 'x-forwarded-for': '0000:0000:0000:0000:0000:0000:0000:0001, 10.0.0.2' })).toBe('::1');
		expect(resolveRealIp('10.0.0.1', { 'x-real-ip': '0000:0000:0000:0000:0000:0000:0000:0001' })).toBe('::1');
		expect(resolveDirect('0000:0000:0000:0000:0000:0000:0000:0001', {})).toBe('::1');
		expect(resolveDirect('2001:0DB8:0000:0000:0000:0000:0000:0001', {})).toBe('2001:db8::1');
	});
});

describe('addressScope dual-stack expanded IPv6 classification', () => {
	it('classifies uWS expanded IPv6 loopback and unspecified addresses', () => {
		expect(addressScope('0000:0000:0000:0000:0000:0000:0000:0001')).toBe('loopback');
		expect(addressScope('[0000:0000:0000:0000:0000:0000:0000:0001]:54321')).toBe('loopback');
		expect(addressScope('0:0:0:0:0:0:0:1')).toBe('loopback');
		expect(addressScope('0000:0000:0000:0000:0000:0000:0000:0000')).toBe('unknown');
		expect(addressScope('[::]:443')).toBe('unknown');
	});

	it('classifies uWS expanded and compressed hex IPv4-mapped IPv6 addresses accurately', () => {
		// Loopback 127.0.0.1
		expect(addressScope('0000:0000:0000:0000:0000:ffff:7f00:0001')).toBe('loopback');
		expect(addressScope('0000:0000:0000:0000:0000:FFFF:7f00:0001')).toBe('loopback');
		expect(addressScope('::ffff:7f00:0001')).toBe('loopback');
		expect(addressScope('::ffff:7f00:1')).toBe('loopback');
		expect(addressScope('[::ffff:127.0.0.1]:54321')).toBe('loopback');
		expect(addressScope('127.0.0.1:54321')).toBe('loopback');

		// RFC1918 10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16
		expect(addressScope('0000:0000:0000:0000:0000:ffff:0a00:0001')).toBe('private');
		expect(addressScope('::ffff:0a00:0001')).toBe('private');
		expect(addressScope('0000:0000:0000:0000:0000:ffff:ac10:0001')).toBe('private');
		expect(addressScope('0000:0000:0000:0000:0000:ffff:ac11:0001')).toBe('private');
		expect(addressScope('0000:0000:0000:0000:0000:ffff:ac1f:ffff')).toBe('private');
		expect(addressScope('0000:0000:0000:0000:0000:ffff:c0a8:0101')).toBe('private');
		expect(addressScope('[0000:0000:0000:0000:0000:ffff:c0a8:0101]:443')).toBe('private');

		// Adjacent non-private boundaries (172.15.0.1, 172.32.0.1) and public
		expect(addressScope('0000:0000:0000:0000:0000:ffff:ac0f:0001')).toBe('public');
		expect(addressScope('0000:0000:0000:0000:0000:ffff:ac20:0001')).toBe('public');
		expect(addressScope('0000:0000:0000:0000:0000:ffff:0808:0808')).toBe('public');
		expect(addressScope('::ffff:0102:0304')).toBe('public');

		// Link-local 169.254.0.0/16
		expect(addressScope('0000:0000:0000:0000:0000:ffff:a9fe:0001')).toBe('link-local');
		expect(addressScope('::ffff:a9fe:0001')).toBe('link-local');
	});

	it('classifies expanded IPv6 unique-local and link-local ranges without prefix false positives', () => {
		// Unique-local fc00::/7
		expect(addressScope('fc00:0000:0000:0000:0000:0000:0000:0001')).toBe('private');
		expect(addressScope('fd12:3456:789a:0000:0000:0000:0000:0001')).toBe('private');
		expect(addressScope('FDFF:ffff:ffff:ffff:ffff:ffff:ffff:ffff')).toBe('private');

		// Link-local fe80::/10 (including bracket + zone + port)
		expect(addressScope('fe80:0000:0000:0000:0000:0000:0000:0001')).toBe('link-local');
		expect(addressScope('FE80:0000:0000:0000:0000:0000:0000:0001%eth0')).toBe('link-local');
		expect(addressScope('[fe80::1%eth0]:54321')).toBe('link-local');
		expect(addressScope('febf:ffff:ffff:ffff:ffff:ffff:ffff:ffff')).toBe('link-local');

		// Non-private / non-link-local boundaries that naive string regexes misclassified
		expect(addressScope('fc::1')).toBe('public'); // 00fc::1, not fc00::/7
		expect(addressScope('fe8::1')).toBe('public'); // 0fe8::1, not fe80::/10
		expect(addressScope('fbff::1')).toBe('public');
		expect(addressScope('fe00::1')).toBe('public');
		expect(addressScope('fec0::1')).toBe('public');

		// Malformed colon-containing strings must return unknown, never public
		expect(addressScope('not:valid:ipv6')).toBe('unknown');
		expect(addressScope('::ffff:10.0.0.1%eth0')).toBe('unknown');
	});
});
