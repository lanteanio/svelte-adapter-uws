import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { handleRequest } from '../src/runtime/handler/request.js';
import { cacheDir } from '../src/runtime/handler/static-assets.js';
import { staticCache } from '../src/runtime/handler/state.js';

// Exercise the real asset cache, request dispatch and conditional response
// with both values of the build option. No network listener is needed.
vi.mock('../src/runtime/manifest-bridge.js', () => ({
	base: '', appPath: '_app', prerendered: new Set(['/about us'])
}));
vi.mock('../src/runtime/handler/state.js', () => ({
	staticCache: new Map(), decodeCache: new Map(), prerenderedDirStyle: new Set()
}));
vi.mock('../src/runtime/handler/config.js', () => ({ ADMIN_PATH: false }));
vi.mock('../src/runtime/handler/http-helpers.js', () => ({ METHODS: { get: 'GET', head: 'HEAD' }, endBody: (res, body) => res.tryEnd(body, body.byteLength) }));
vi.mock('../src/runtime/handler/canonical-host.js', () => ({ canonicalRedirectEnabled: false }));
vi.mock('../src/runtime/handler/admin.js', () => ({}));
vi.mock('../src/runtime/handler/state-pool.js', () => ({}));
vi.mock('../src/runtime/handler/lifecycle.js', () => ({}));
vi.mock('../src/runtime/handler/ssr.js', () => ({}));
const tracing = vi.hoisted(() => ({ enabled: false }));
vi.mock('../src/runtime/tracing.js', () => ({
	get tracingEnabled() { return tracing.enabled; },
	traceHttp: (_name, _res, _opts, run) => run(),
	extractTraceContext: () => undefined
}));

const modified = 'Thu, 02 Jan 2020 03:04:05 GMT';

function request(url, method, headers) {
	const reads = [];
	const res = {
		headers: {},
		cork(fn) { fn(); },
		writeStatus(value) { this.status = Number(value.slice(0, 3)); },
		writeHeader(key, value) { this.headers[key] = value; },
		end(body) { this.body = body; },
		tryEnd(body) { this.body = body; return [true, true]; },
		endWithoutBody() {}
	};
	handleRequest(res, {
		getMethod: () => method,
		getUrl: () => url,
		getQuery: () => '',
		getHeader(key) {
			if (key === 'if-modified-since' || key === 'if-unmodified-since') reads.push(key);
			return headers[key] || '';
		}
	});
	return { ...res, reads };
}

afterEach(() => {
	staticCache.clear();
	vi.unstubAllGlobals();
});

describe.each([false, true])('staticLastModified=%s', dates => {
	it.each([false, true])('reads date validators only when enabled, tracing=%s', traced => {
		tracing.enabled = traced;
		vi.stubGlobal('STATIC_LAST_MODIFIED', dates);
		vi.stubGlobal('STATIC_DOTFILES', false);
		vi.stubGlobal('PRECOMPRESS', false);
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'static-reads-'));
		try {
			for (const name of ['plain.txt', 'some file.txt', 'about us.html']) {
				const file = path.join(dir, name);
				fs.writeFileSync(file, 'sample');
				fs.utimesSync(file, new Date(modified), new Date(modified));
			}
			const root = fs.realpathSync(dir);
			const stat = vi.spyOn(fs, 'statSync');
			try {
				cacheDir(dir, '', false);
				expect(stat.mock.calls.filter(([file]) => typeof file === 'string' && path.dirname(file) === root)).toEqual([]);
			} finally {
				stat.mockRestore();
			}
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}

		for (const url of ['/plain.txt', '/some%20file.txt', '/about%20us']) {
			const cached = request(url, 'get', { 'if-modified-since': modified });
			expect(cached.status).toBe(dates ? 304 : 200);
			expect(cached.headers['last-modified']).toBe(dates ? modified : undefined);
			expect(cached.headers.etag).toBeTruthy();
			expect(cached.reads.sort()).toEqual(dates ? ['if-modified-since', 'if-unmodified-since'] : []);
			if (!dates) expect(cached.body.toString()).toBe('sample');
			const prior = { 'if-unmodified-since': 'Wed, 01 Jan 2020 03:04:05 GMT' };
			expect(request(url, 'head', prior).status).toBe(dates ? 412 : 200);
			expect(request(url, 'head', { 'if-none-match': cached.headers.etag }).status).toBe(304);
		}
	});
});
