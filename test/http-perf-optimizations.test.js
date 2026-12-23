import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { describe, it, expect, afterEach, vi } from 'vitest';

vi.hoisted(() => {
	globalThis.PRECOMPRESS = true;
	globalThis.STATIC_LAST_MODIFIED = true;
	globalThis.STATIC_DOTFILES = false;
	globalThis.WS_OPTIONS = {};
	globalThis.ENV_PREFIX = '';
});
// The compressors still compress; the calls say which lane a body took.
vi.mock('node:zlib', async (original) => {
	const real = await original();
	const watched = Object.fromEntries(
		['brotliCompressSync', 'brotliCompress', 'gzipSync', 'gzip', 'zstdCompressSync', 'zstdCompress']
			.filter((name) => typeof real[name] === 'function')
			.map((name) => [name, vi.fn(real[name])])
	);
	return { ...real, ...watched, default: { ...real.default, ...watched } };
});
vi.mock('../src/runtime/manifest-bridge.js', () => ({
	base: '', appPath: '_app', prerendered: new Set(), routePatterns: []
}));
const serverMock = vi.hoisted(() => ({
	respond: async () => new Response('ok')
}));
vi.mock('../src/runtime/_init.js', () => ({
	server: serverMock
}));
vi.mock('../src/runtime/handler/platform.js', () => ({ platform: {} }));
vi.mock('../src/runtime/ws-handler-bridge.js', () => ({ wsModule: {} }));
vi.mock('../src/runtime/handler/canonical-host.js', () => ({
	canonicalRedirectEnabled: false,
	tryCanonicalHostRedirect: () => false
}));
vi.mock('../src/runtime/handler/admin.js', () => ({ adminRouteMounted: false }));
vi.mock('../src/runtime/handler/lifecycle.js', () => ({ requestDone: () => {} }));
vi.mock('../src/runtime/handler/config.js', () => ({
	ADMIN_PATH: false,
	origin: '',
	address_header: '',
	bodyLimitFor: () => 512 * 1024,
	get_origin: () => 'http://localhost',
	isTrustedProxyPeer: () => false,
	WS_COMPRESSION_ON: false,
	trusted_proxies: [],
	resolveClientIp: () => '127.0.0.1',
	resolveTransportAddress: () => '127.0.0.1',
	closeHookRegistered: false
}));

import { cacheDir, serveStatic } from '../src/runtime/handler/static-assets.js';
import { handleRequest } from '../src/runtime/handler/request.js';
import { staticCache } from '../src/runtime/handler/state.js';
import { acquireState, releaseState, openRequestSignal, closeRequestSignal } from '../src/runtime/handler/state-pool.js';
import { handleSSR, varyIncludesAcceptEncoding } from '../src/runtime/handler/ssr.js';
import { readUwsUpgradeRequest } from '../src/runtime/utils/ws-handshake.js';

function createMockStaticRes() {
	let status = '';
	/** @type {[string, string][]} */
	const headers = [];
	/** @type {Buffer[]} */
	const chunks = [];
	let ended = false;
	let closed = false;
	let abortCb = null;
	let resolveDone;
	const done = new Promise((r) => { resolveDone = r; });

	const res = {
		onAborted(cb) { abortCb = cb; return res; },
		onWritable() { return res; },
		cork(fn) { fn(); return res; },
		writeStatus(s) { status = s; return res; },
		writeHeader(k, v) { headers.push([String(k).toLowerCase(), String(v)]); return res; },
		tryEnd(chunk, total) {
			const buf = Buffer.from(chunk);
			chunks.push(buf);
			const written = chunks.reduce((acc, c) => acc + c.byteLength, 0);
			const finished = written >= total;
			if (finished) {
				ended = true;
				resolveDone();
			}
			return [true, finished];
		},
		end(chunk) {
			if (chunk !== undefined) chunks.push(Buffer.from(chunk));
			ended = true;
			resolveDone();
			return res;
		},
		endWithoutBody() {
			ended = true;
			resolveDone();
			return res;
		},
		close() {
			closed = true;
			resolveDone();
			return res;
		},
		triggerAbort() {
			if (abortCb) abortCb();
			resolveDone();
		},
		done,
		get status() { return status; },
		get headers() { return headers; },
		get body() { return Buffer.concat(chunks); },
		get ended() { return ended; },
		get closed() { return closed; }
	};
	return res;
}

describe('bounded static asset memory and disk-backed streaming', () => {
	/** @type {string[]} */
	const tempDirs = [];
	/** @type {string[]} */
	const addedKeys = [];

	afterEach(() => {
		for (const k of addedKeys.splice(0)) staticCache.delete(k);
		for (const d of tempDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
	});

	it('keeps small files in RAM and streams files over maxFileBytes or maxTotalBytes from disk', async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'adapter-uws-static-cap-'));
		tempDirs.push(dir);
		const prefix = '/__cap_' + Date.now();

		const small = Buffer.from('small-in-memory-asset');
		const medium = Buffer.from('M'.repeat(4000));
		const large = Buffer.from('L'.repeat(12000));
		const gzLarge = zlib.gzipSync(large);
		fs.writeFileSync(path.join(dir, 'small.txt'), small);
		fs.writeFileSync(path.join(dir, 'medium.txt'), medium);
		fs.writeFileSync(path.join(dir, 'large.txt'), large);
		fs.writeFileSync(path.join(dir, 'large.txt.gz'), gzLarge);

		// maxFileBytes = 5000, maxTotalBytes = 1000:
		// small (21 B) fits, medium (4000 B) exceeds maxTotalBytes -> disk, large (12000 B) exceeds maxFileBytes -> disk.
		cacheDir(dir, prefix, false, null, null, { maxFileBytes: 5000, maxTotalBytes: 1000 });
		const kSmall = `${prefix}/small.txt`;
		const kMed = `${prefix}/medium.txt`;
		const kLarge = `${prefix}/large.txt`;
		addedKeys.push(kSmall, kMed, kLarge);

		const eSmall = staticCache.get(kSmall);
		const eMed = staticCache.get(kMed);
		const eLarge = staticCache.get(kLarge);

		expect(eSmall).toBeDefined();
		expect(eSmall.buffer).not.toBeNull();
		expect(eMed).toBeDefined();
		expect(eMed.buffer).toBeNull();
		expect(eMed.filePath).toBeTruthy();
		expect(eLarge).toBeDefined();
		expect(eLarge.buffer).toBeNull();
		expect(eLarge.filePath).toBeTruthy();
		expect(eLarge.etag).toMatch(/^"[A-Za-z0-9_-]+"$/);

		// 200 full disk stream
		const res200 = createMockStaticRes();
		serveStatic(res200, eLarge, '', '', false, '', '', '', '', '');
		await res200.done;
		expect(res200.status).toBe('200 OK');
		expect(res200.body.equals(large)).toBe(true);

		// 206 partial disk stream
		const res206 = createMockStaticRes();
		serveStatic(res206, eLarge, '', '', false, 'bytes=100-199', '', '', '', '');
		await res206.done;
		expect(res206.status).toBe('206 Partial Content');
		expect(res206.body.byteLength).toBe(100);
		expect(res206.headers.some(([k, v]) => k === 'content-range' && v === 'bytes 100-199/12000')).toBe(true);

		// 416 unsatisfiable range on disk-backed entry
		const res416 = createMockStaticRes();
		serveStatic(res416, eLarge, '', '', false, 'bytes=99999-', '', '', '', '');
		await res416.done;
		expect(res416.status).toBe('416 Range Not Satisfiable');

		// HEAD on disk-backed entry completes synchronously with zero body bytes
		const resHead = createMockStaticRes();
		serveStatic(resHead, eLarge, '', '', true, '', '', '', '', '');
		await resHead.done;
		expect(resHead.status).toBe('200 OK');
		expect(resHead.body.byteLength).toBe(0);

		// 304 ETag revalidation on disk-backed entry
		const res304 = createMockStaticRes();
		serveStatic(res304, eLarge, '', eLarge.etag, false, '', '', '', '', '');
		await res304.done;
		expect(res304.status).toBe('304 Not Modified');
		expect(res304.body.byteLength).toBe(0);

		// Precompressed gzip variant on disk-backed entry
		const resGz = createMockStaticRes();
		serveStatic(resGz, eLarge, 'gzip', '', false, '', '', '', '', '');
		await resGz.done;
		expect(resGz.status).toBe('200 OK');
		expect(resGz.headers.some(([k, v]) => k === 'content-encoding' && v === 'gzip')).toBe(true);
		expect(zlib.gunzipSync(resGz.body).equals(large)).toBe(true);
	});

	it('handles zero-byte disk-backed files without throwing RangeError', async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'adapter-uws-static-empty-'));
		tempDirs.push(dir);
		const prefix = '/__empty_' + Date.now();
		fs.writeFileSync(path.join(dir, 'empty.txt'), Buffer.alloc(0));

		cacheDir(dir, prefix, false, null, null, { maxFileBytes: -1, maxTotalBytes: 0 });
		const key = `${prefix}/empty.txt`;
		addedKeys.push(key);
		const entry = staticCache.get(key);
		expect(entry.buffer).toBeNull();
		expect(entry.byteLength).toBe(0);

		const res = createMockStaticRes();
		serveStatic(res, entry, '', '', false, '', '', '', '', '');
		await res.done;
		expect(res.status).toBe('200 OK');
		expect(res.body.byteLength).toBe(0);
	});
});

describe('request signal of a pooled request state', () => {
	it('stays with its request once the state serves another one', async () => {
		const seen = [];
		serverMock.respond = async (req) => {
			seen.push(req.signal, req.clone().signal);
			return new Response('ok');
		};
		const send = async (state, target) => {
			const res = createMockStaticRes();
			await handleSSR(res, 'GET', target, { host: 'localhost' }, '127.0.0.1', state, '127.0.0.1');
			await res.done;
			return res;
		};
		const first = acquireState();
		const firstController = openRequestSignal();
		first.signal = firstController.signal;
		await send(first, '/iso-a');
		closeRequestSignal(firstController);
		releaseState(first);

		const second = acquireState();
		expect(second).toBe(first);
		expect(second.signal).toBeNull();
		const secondController = openRequestSignal();
		second.signal = secondController.signal;
		try {
			await send(second, '/iso-b');
			secondController.abort('second');
			expect(seen.map((signal) => signal.aborted)).toEqual([false, false, true, true]);
			expect(seen[3].reason).toBe('second');
		} finally {
			closeRequestSignal(secondController);
			releaseState(second);
		}

		// A state without a signal is accepted too.
		expect((await send({ aborted: false }, '/plain-state')).status).toBe('200');
	});
});

describe('single-pass WebSocket upgrade header capture', () => {
	it('captures both header map and RFC 6455 handshake counts in one req.forEach walk', () => {
		let forEachCalls = 0;
		let getHeaderCalls = 0;
		const pairs = [
			['host', 'example.com'],
			['upgrade', 'websocket'],
			['connection', 'keep-alive, Upgrade'],
			['sec-websocket-key', 'dGhlIHNhbXBsZSBub25jZQ=='],
			['sec-websocket-version', '13'],
			['origin', 'https://example.com'],
			['x-custom', 'one'],
			['x-custom', 'two']
		];
		const req = {
			forEach(cb) {
				forEachCalls++;
				for (const [k, v] of pairs) cb(k, v);
			},
			getHeader() {
				getHeaderCalls++;
				return '';
			}
		};
		const headers = Object.create(null);
		const { handshake, ambiguousHeader } = readUwsUpgradeRequest(req, headers);

		expect(forEachCalls).toBe(1);
		expect(getHeaderCalls).toBe(0);
		expect(ambiguousHeader).toBeNull();
		expect(handshake).toEqual({
			upgrades: 1,
			keys: 1,
			versions: 1,
			connectionUpgrade: true,
			upgrade: 'websocket',
			key: 'dGhlIHNhbXBsZSBub25jZQ==',
			version: '13'
		});
		expect(headers.host).toBe('example.com');
		expect(headers.origin).toBe('https://example.com');
		expect(headers['x-custom']).toBe('one, two');
	});
});

describe('Vary: Accept-Encoding deduplication helper', () => {
	it('negotiates from the same headers even when the first writer finishes before the waiter starts', async () => {
		const text = 'shared response '.repeat(256);
		let response;
		let renders = 0;
		serverMock.respond = async () => {
			renders++;
			response = new Response(text, {
				headers: { 'cache-control': 'public', 'content-type': 'text/plain', etag: '"shared"', vary: 'Accept' }
			});
			return response;
		};
		const send = (res, encoding) => handleSSR(res, 'GET', '/shared-headers',
			{ 'accept-encoding': encoding, host: 'localhost' }, '127.0.0.1', { aborted: false });
		await send(createMockStaticRes(), 'identity');
		const first = createMockStaticRes();
		const waiter = createMockStaticRes();
		const end = first.end;
		first.end = (...args) => {
			const result = end(...args);
			// Even a cached set of output headers would be insufficient if
			// the next writer still negotiated against the original response.
			response.headers.set('cache-control', 'private, no-transform');
			response.headers.set('content-type', 'application/octet-stream');
			response.headers.set('content-length', '1');
			return result;
		};
		await Promise.all([send(first, 'identity'), send(waiter, 'gzip')]);
		expect(renders).toBe(2);
		expect(first.body.toString()).toBe(text);
		expect(first.headers).toContainEqual(['etag', '"shared"']);
		expect(first.headers).toContainEqual(['vary', 'Accept']);
		expect(waiter.headers).toContainEqual(['content-encoding', 'gzip']);
		expect(waiter.headers).toContainEqual(['etag', 'W/"shared"']);
		expect(waiter.headers).toContainEqual(['vary', 'Accept, Accept-Encoding']);
		expect(zlib.gunzipSync(waiter.body).toString()).toBe(text);
	});

	it('detects existing Accept-Encoding or wildcard tokens case-insensitively', () => {
		expect(varyIncludesAcceptEncoding('')).toBe(false);
		expect(varyIncludesAcceptEncoding('Accept')).toBe(false);
		expect(varyIncludesAcceptEncoding('Accept-Language, Cookie')).toBe(false);
		expect(varyIncludesAcceptEncoding('Accept-Encoding')).toBe(true);
		expect(varyIncludesAcceptEncoding('accept-encoding')).toBe(true);
		expect(varyIncludesAcceptEncoding('Accept, Accept-Encoding, Origin')).toBe(true);
		expect(varyIncludesAcceptEncoding('*')).toBe(true);
		expect(varyIncludesAcceptEncoding('Accept, *')).toBe(true);
	});

	it('adds Accept-Encoding to Vary once', async () => {
		const bigHtml = '<html><body>' + 'hello world repeated content '.repeat(3000) + '</body></html>';

		// Existing Vary: Accept-Encoding should not be duplicated
		serverMock.respond = async () => new Response(bigHtml, {
			status: 200,
			headers: {
				'content-type': 'text/html; charset=utf-8',
				'vary': 'Accept, Accept-Encoding'
			}
		});
		const res1 = createMockStaticRes();
		const state1 = acquireState();
		try {
			await handleSSR(
				res1, 'GET', '/big-page',
				{ 'accept-encoding': 'gzip', host: 'localhost' },
				'127.0.0.1', state1, '127.0.0.1'
			);
			await res1.done;
			expect(res1.status).toBe('200');
			expect(res1.headers.some(([k, v]) => k === 'content-encoding' && v === 'gzip')).toBe(true);
			const varyHeaders = res1.headers.filter(([k]) => k === 'vary');
			expect(varyHeaders).toEqual([['vary', 'Accept, Accept-Encoding']]);
			expect(zlib.gunzipSync(res1.body).toString('utf8')).toBe(bigHtml);
		} finally {
			releaseState(state1);
		}

		// Existing Vary: Accept gets Accept-Encoding appended once
		serverMock.respond = async () => new Response('x'.repeat(2048), {
			status: 200,
			headers: {
				'content-type': 'text/html; charset=utf-8',
				'vary': 'Accept'
			}
		});
		const res2 = createMockStaticRes();
		const state2 = acquireState();
		try {
			await handleSSR(
				res2, 'GET', '/small-page',
				{ 'accept-encoding': 'gzip', host: 'localhost' },
				'127.0.0.1', state2, '127.0.0.1'
			);
			await res2.done;
			const varyHeaders2 = res2.headers.filter(([k]) => k === 'vary');
			expect(varyHeaders2).toEqual([['vary', 'Accept, Accept-Encoding']]);
		} finally {
			releaseState(state2);
		}
	});
});

describe('dynamic compression lanes', () => {
	const codings = {
		gzip: { sync: 'gzipSync', async: 'gzip', decode: zlib.gunzipSync },
		br: { sync: 'brotliCompressSync', async: 'brotliCompress', decode: zlib.brotliDecompressSync },
		...(typeof zlib.zstdCompressSync === 'function' && {
			zstd: { sync: 'zstdCompressSync', async: 'zstdCompress', decode: zlib.zstdDecompressSync }
		})
	};
	const line = '<li class="row"><a href="/items/7">hello world</a></li>\n';
	const render = async (coding, size) => {
		const text = line.repeat(Math.ceil(size / line.length)).slice(0, size);
		serverMock.respond = async () => new Response(text, { headers: { 'content-type': 'text/html' } });
		for (const { sync, async } of Object.values(codings)) { zlib[sync].mockClear(); zlib[async].mockClear(); }
		const res = createMockStaticRes();
		await handleSSR(res, 'GET', '/lane', { 'accept-encoding': coding, host: 'localhost' }, '127.0.0.1', { aborted: false });
		await res.done;
		return { res, text };
	};

	it.each(Object.keys(codings).flatMap((coding) => {
		const limit = (coding === 'gzip' ? 8 : 64) * 1024;
		return [
			[coding, limit, 'sync'],
			[coding, limit + 1, 'async'],
			[coding, 1024 * 1024, 'async'],
			[coding, 1024 * 1024 + 1, 'none']
		];
	}))('%s of %i bytes: %s', async (coding, size, lane) => {
		const { sync, async, decode } = codings[coding];
		const { res, text } = await render(coding, size);
		expect([zlib[sync].mock.calls.length, zlib[async].mock.calls.length])
			.toEqual([lane === 'sync' ? 1 : 0, lane === 'async' ? 1 : 0]);
		const encoded = res.headers.some(([k, v]) => k === 'content-encoding' && v === coding);
		expect(encoded).toBe(lane !== 'none');
		expect((encoded ? decode(res.body) : res.body).toString()).toBe(text);
	});

	it('serves the other codings on a Node.js version without zstd', async () => {
		const real = await vi.importActual('node:zlib');
		vi.resetModules();
		vi.doMock('node:zlib', () => ({ ...real, zstdCompress: undefined, zstdCompressSync: undefined }));
		try {
			const old = await import('../src/runtime/handler/ssr.js');
			serverMock.respond = async () => new Response(line.repeat(100), { headers: { 'content-type': 'text/html' } });
			const coding = async (accept) => {
				const res = createMockStaticRes();
				await old.handleSSR(res, 'GET', '/no-zstd', { 'accept-encoding': accept, host: 'localhost' }, '127.0.0.1', { aborted: false });
				await res.done;
				return res.headers.find(([k]) => k === 'content-encoding')?.[1];
			};
			expect(await coding('gzip, deflate, br, zstd')).toBe('br');
			expect(await coding('gzip, zstd')).toBe('gzip');
			expect(await coding('zstd')).toBeUndefined();
		} finally {
			vi.doUnmock('node:zlib');
			vi.resetModules();
		}
	});

	it('compresses a small page with gzip as well as a large one', async () => {
		const { res, text } = await render('gzip', 8 * 1024);
		expect(res.body.byteLength).toBeLessThanOrEqual(zlib.gzipSync(text, { level: 6 }).byteLength);
		expect(res.body.byteLength).toBeLessThan(zlib.gzipSync(text, { level: 1 }).byteLength);
	});
});

describe('static request fast path header reads', () => {
	const tempDirs = [];
	const addedKeys = [];

	afterEach(() => {
		for (const k of addedKeys.splice(0)) staticCache.delete(k);
		for (const d of tempDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
	});

	it('skips req.getHeader(if-range) when no Range header is present', () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'adapter-uws-ifrange-'));
		tempDirs.push(dir);
		const prefix = '/__ifr_' + Date.now();
		fs.writeFileSync(path.join(dir, 'asset.txt'), 'hello-static');
		cacheDir(dir, prefix, false);
		const key = `${prefix}/asset.txt`;
		addedKeys.push(key);

		const readNoRange = [];
		const res1 = createMockStaticRes();
		handleRequest(res1, {
			getMethod: () => 'get',
			getUrl: () => key,
			getQuery: () => '',
			getHeader(name) {
				readNoRange.push(name);
				return '';
			}
		});
		expect(res1.status).toBe('200 OK');
		expect(readNoRange).not.toContain('if-range');

		const readWithRange = [];
		const res2 = createMockStaticRes();
		handleRequest(res2, {
			getMethod: () => 'get',
			getUrl: () => key,
			getQuery: () => '',
			getHeader(name) {
				readWithRange.push(name);
				if (name === 'range') return 'bytes=0-4';
				return '';
			}
		});
		expect(res2.status).toBe('206 Partial Content');
		expect(readWithRange).toContain('if-range');
	});
});
