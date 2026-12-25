// Strict mode refuses loopback, so a redirect from a public first hop can only
// be exercised with a stub transport. Each request answers 302 to `location`.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { EventEmitter } from 'node:events';

const hop = vi.hoisted(() => ({ requested: [], location: '' }));

vi.mock('node:http', async (importOriginal) => {
	const actual = await importOriginal();
	const request = (url, _options, onResponse) => {
		const req = new EventEmitter();
		req.end = () => {
			hop.requested.push(String(url));
			const res = new EventEmitter();
			res.statusCode = 302;
			res.headers = { location: hop.location };
			res.destroy = () => {};
			setImmediate(() => onResponse(res));
		};
		req.destroy = () => {};
		return req;
	};
	return { ...actual, default: { ...actual.default, request }, request };
});

const { deliverWebhook } = await import('../src/plugins/webhooks/server.js');

describe('webhook redirect hops', () => {
	beforeEach(() => {
		hop.requested.length = 0;
	});

	it.each([
		['//@93.184.216.34/x', 'userinfo'],
		['http://a.com\\@93.184.216.34/', 'userinfo'],
		['http://[2001:db9:64::a9fe:a9fe]/', 'metadata'],
		['http://169.254.169.254/latest', 'metadata']
	])('refuses Location %s before following it', async (location, reason) => {
		hop.location = location;
		const outcome = await deliverWebhook({
			url: 'http://hooks.test/start',
			resolve: async () => ['93.184.216.34'],
			nat64Prefix: '2001:db9:64::/96',
			timeoutMs: 500,
			retry: { attempts: 1 }
		}, 't', 'e', { a: 1 });
		expect(outcome.ok === false && outcome.err.message).toContain('blocked by SSRF guard (' + reason + ')');
		expect(hop.requested).toEqual(['http://hooks.test/start']);
	});

	it.each(['http://@hooks.test/start', 'http://a.com\\@hooks.test/start'])('refuses raw userinfo in the initial URL %s', async (url) => {
		const outcome = await deliverWebhook({
			url,
			resolve: async () => ['93.184.216.34'],
			timeoutMs: 500,
			retry: { attempts: 1 }
		}, 't', 'e', { a: 1 });
		expect(outcome.ok === false && outcome.err.message).toContain('blocked by SSRF guard (userinfo)');
		expect(hop.requested).toEqual([]);
	});

	it.each([
		['a private address in the answer', { resolve: async (host) => host === 'hooks.test' ? ['93.184.216.34'] : ['93.184.216.34', '10.0.0.5'] }, 'rfc1918'],
		['a target validateUrl turns down', { resolve: async () => ['93.184.216.34'], validateUrl: (url) => new URL(url).hostname === 'hooks.test' }, 'validate-url-rejected']
	])('refuses to follow a redirect to a name with %s', async (_, config, reason) => {
		hop.location = 'http://internal.test/next';
		const outcome = await deliverWebhook({
			url: 'http://hooks.test/start', timeoutMs: 500, retry: { attempts: 1 }, ...config
		}, 't', 'e', { a: 1 });
		expect(outcome.ok === false && outcome.err.message).toContain('blocked by SSRF guard (' + reason + ')');
		expect(hop.requested).toEqual(['http://hooks.test/start']);
	});

	// A literal is never resolved, so the first check alone has to know the prefix.
	it.each([
		['a9fe:a9fe', 'metadata'], ['7f00:1', 'loopback'], ['a00:1', 'rfc1918'], ['5db8:d822', null]
	])('reads the IPv4 address in a NAT64 literal ending in %s', async (low, reason) => {
		hop.location = '';
		const url = 'http://[2001:db9:64::' + low + ']/hook';
		const outcome = await deliverWebhook({
			url, nat64Prefix: '2001:db9:64::/96', timeoutMs: 500, retry: { attempts: 1 }
		}, 't', 'e', { a: 1 });
		expect(outcome.ok === false && outcome.err.message).toContain(reason ? 'blocked by SSRF guard (' + reason + ')' : 'redirect-no-location');
		expect(hop.requested).toEqual(reason ? [] : [url]);
	});

	it.each(['http://[2001:db9:64::a9fe:a9fe]/', 'http://hooks.test/start'])('sends nothing to %s with a nat64Prefix that cannot be read', async (url) => {
		const outcome = await deliverWebhook({
			url,
			resolve: async () => ['93.184.216.34'],
			nat64Prefix: '2001:db9:64::',
			timeoutMs: 500,
			retry: { attempts: 1 }
		}, 't', 'e', { a: 1 });
		expect(outcome.ok === false && outcome.err.message).toContain('blocked by SSRF guard (invalid-nat64-prefix)');
		expect(hop.requested).toEqual([]);
	});

	it('follows a redirect to another public host', async () => {
		hop.location = 'http://other.test/next';
		const outcome = await deliverWebhook({
			url: 'http://hooks.test/start',
			resolve: async () => ['93.184.216.34'],
			maxRedirects: 1,
			timeoutMs: 500,
			retry: { attempts: 1 }
		}, 't', 'e', { a: 1 });
		expect(outcome.ok === false && outcome.err.message).toContain('too many redirects');
		expect(hop.requested).toEqual(['http://hooks.test/start', 'http://other.test/next']);
	});
});
