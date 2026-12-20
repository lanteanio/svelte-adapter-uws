import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { hasUWS, startRealRuntime } from './helpers/real-runtime.js';

const describeUWS = hasUWS ? describe : describe.skip;
const CONTENT = Buffer.from('Representation-specific weak ETag comparison.\n'.repeat(200));
function request(port, method, coding, headers = {}, target = '/weak-etag/doc.txt') {
	return new Promise((resolve, reject) => {
		const req = http.request({ port, host: '127.0.0.1', method, path: target, headers: { 'Accept-Encoding': coding, ...headers } }, (res) => {
			const chunks = [];
			res.on('data', (chunk) => chunks.push(chunk));
			res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
			res.on('error', reject);
		});
		req.setTimeout(10000, () => req.destroy(new Error('HTTP response timed out')));
		req.on('error', reject);
		req.end();
	});
}

describeUWS('static entity tags on the wire', () => {
	let server;
	let dir;
	let immutable;
	it('keeps entity-tag revalidation by default without file dates', async () => {
		const { cacheDir } = await import('./fixture/build/handler/static-assets.js');
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'uws-static-validators-'));
		try {
			const file = path.join(dir, 'sample.txt');
			const time = new Date('2020-01-02T03:04:05Z');
			fs.writeFileSync(file, 'sample');
			fs.utimesSync(file, time, time);
			cacheDir(dir, '/tag-only', false);
		} finally { fs.rmSync(dir, { recursive: true, force: true }); }

		const url = server.httpUrl + '/tag-only/sample.txt';
		for (const method of ['GET', 'HEAD']) {
			for (const headers of [{ 'if-modified-since': 'Fri, 02 Jan 2026 03:04:05 GMT' }, { 'if-unmodified-since': 'Sat, 01 Jan 2000 00:00:00 GMT' }]) {
				const full = await fetch(url, { method, headers });
				expect(full.status).toBe(200);
				expect(full.headers.has('last-modified')).toBe(false);
				expect(await full.text()).toBe(method === 'GET' ? 'sample' : '');
				const etag = full.headers.get('etag');
				expect(etag).toBeTruthy();
				const cached = await fetch(url, { method, headers: { 'if-none-match': etag } });
				expect(cached.status).toBe(304);
				expect(cached.headers.get('etag')).toBe(etag);
				expect(cached.headers.has('last-modified')).toBe(false);
			}
		}
	});


	const variants = {};
	beforeAll(async () => {
		server = await startRealRuntime();
		dir = fs.mkdtempSync(path.join(os.tmpdir(), 'uws-weak-etag-'));
		const file = path.join(dir, 'doc.txt');
		fs.writeFileSync(file, CONTENT);
		fs.writeFileSync(file + '.br', zlib.brotliCompressSync(CONTENT));
		fs.writeFileSync(file + '.gz', zlib.gzipSync(CONTENT));
		const mtime = new Date('2026-01-02T03:04:05Z');
		fs.utimesSync(file, mtime, mtime);
		const changed = Buffer.from(CONTENT);
		changed[0]++;
		for (const [name, bytes, time] of [
			['copy', CONTENT, new Date('2020-01-02T03:04:05Z')],
			['replace', changed, mtime],
			['resize', CONTENT.subarray(1), mtime]
		]) {
			const asset = path.join(dir, name + '.txt');
			fs.writeFileSync(asset, bytes);
			fs.writeFileSync(asset + '.br', zlib.brotliCompressSync(bytes));
			fs.writeFileSync(asset + '.gz', zlib.gzipSync(bytes));
			fs.utimesSync(asset, time, time);
		}
		const { appPath } = await import('./fixture/build/manifest-bridge.js');
		immutable = '/weak-etag/' + appPath + '/immutable/etag.js';
		fs.mkdirSync(path.join(dir, appPath, 'immutable'), { recursive: true });
		fs.writeFileSync(path.join(dir, appPath, 'immutable', 'etag.js'), CONTENT);
		const { cacheDir } = await import('./fixture/build/handler/static-assets.js');
		cacheDir(dir, '/weak-etag', true);
		for (const coding of ['identity', 'br', 'gzip']) {
			variants[coding] = await request(server.port, 'GET', coding);
			expect(variants[coding].status).toBe(200);
			expect(variants[coding].headers.etag).toMatch(coding === 'identity' ? /^".+"$/ : /^W\/".+"$/);
			const decode = coding === 'br' ? zlib.brotliDecompressSync : coding === 'gzip' ? zlib.gunzipSync : (body) => body;
			expect(decode(variants[coding].body)).toEqual(CONTENT);
		}
		expect(new Set(Object.values(variants).map((value) => value.headers.etag)).size).toBe(3);
	}, 400000);
	afterAll(async () => {
		await server?.stop();
		if (dir) fs.rmSync(dir, { recursive: true, force: true });
	});
	it.each(['identity', 'br', 'gzip'])('revalidates %s by content across builds', async coding => {
		const tag = variants[coding].headers.etag;
		const conditional = { 'If-None-Match': tag };
		const same = await request(server.port, 'GET', coding, conditional, '/weak-etag/copy.txt');
		expect(same.status).toBe(304);
		expect(same.headers.etag).toBe(tag);
		for (const name of ['replace', 'resize']) {
			const res = await request(server.port, 'GET', coding, conditional, '/weak-etag/' + name + '.txt');
			expect(res.status).toBe(200);
			expect(res.headers.etag).not.toBe(tag);
			expect(res.body).not.toEqual(variants[coding].body);
		}
	});

	for (const method of ['GET', 'HEAD']) {
		for (const coding of ['identity', 'br', 'gzip']) {
			it(method + ' weakly compares its selected ' + coding + ' validator, alone and in lists', async () => {
				const tag = variants[coding].headers.etag;
				const opaque = tag.replace('W/', '');
				for (const value of [tag, 'W/' + opaque, opaque, '"foreign,tag", ' + opaque, ', W/"other",\t' + opaque + ', ', '*']) {
					const res = await request(server.port, method, coding, { 'If-None-Match': value, Range: 'bytes=0-9' });
					expect(res.status, value).toBe(304);
					expect(res.body.length).toBe(0);
					expect(res.headers.etag).toBe(tag);
					expect(res.headers.vary).toBe('Accept-Encoding');
					expect(res.headers['cache-control']).toBe(variants[coding].headers['cache-control']);
					expect(res.headers['content-range']).toBeUndefined();
				}
			});
			it(method + ' keeps ' + coding + ' revalidation separate from other representations and dates', async () => {
				const own = variants[coding];
				const other = variants[coding === 'identity' ? 'br' : 'identity'].headers.etag;
				for (const value of [other, other.replace('W/', ''), '"unrelated"', own.headers.etag.replace('W/', '').toUpperCase()]) {
					const res = await request(server.port, method, coding, { 'If-None-Match': value, 'If-Modified-Since': 'Fri, 01 Jan 2100 00:00:00 GMT' });
					expect(res.status, value).toBe(200);
					expect(res.headers.etag).toBe(own.headers.etag);
					expect(res.body).toEqual(method === 'HEAD' ? Buffer.alloc(0) : own.body);
				}
			});
			it(method + ' rejects malformed weak syntax for ' + coding, async () => {
				const opaque = variants[coding].headers.etag.replace('W/', '');
				for (const value of ['w/' + opaque, 'W/ ' + opaque, 'W/W/' + opaque, opaque.slice(1, -1), '"prefix,' + opaque + ',suffix"']) {
					const res = await request(server.port, method, coding, { 'If-None-Match': value });
					expect(res.status, value).toBe(200);
					expect(res.body).toEqual(method === 'HEAD' ? Buffer.alloc(0) : variants[coding].body);
				}
			});
			it(method + ' preserves independent If-Match and If-Range policies for ' + coding, async () => {
				const own = variants[coding].headers.etag;
				const other = variants[coding === 'identity' ? 'br' : 'identity'].headers.etag;
				// Earlier releases issued the identity tag with the weak prefix.
				for (const tag of [own, other, 'W/' + variants.identity.headers.etag, '*']) {
					const res = await request(server.port, method, coding, { 'If-Match': tag });
					expect(res.status).toBe(200);
					expect(res.body).toEqual(method === 'HEAD' ? Buffer.alloc(0) : variants[coding].body);
				}
				for (const tag of [variants.br.headers.etag.slice(2), 'W/' + variants.gzip.headers.etag, 'W/"unknown"']) {
					const res = await request(server.port, method, coding, { 'If-Match': tag, 'If-None-Match': own });
					expect(res.status).toBe(412);
					expect(res.body.length).toBe(0);
				}
				const range = await request(server.port, method, coding, { 'If-Range': own, Range: 'bytes=0-9' });
				expect(range.status).toBe(coding === 'identity' ? 206 : 200);
				expect(range.headers['content-range']).toBe(coding === 'identity' ? `bytes 0-9/${CONTENT.length}` : undefined);
			});
		}
		it(method + ' distinguishes reversed offsets from a range past the last byte', async () => {
			const past = await request(server.port, method, 'identity', { Range: 'BYTES=' + '9'.repeat(310) + '-' });
			expect(past.status).toBe(416);
			expect(past.headers['content-range']).toBe('bytes */' + CONTENT.length);
			const reversed = await request(server.port, method, 'identity', { Range: 'bytes=9007199254740993-9007199254740992' });
			expect(reversed.status).toBe(200);
			expect(reversed.headers['content-range']).toBeUndefined();
			expect(reversed.body).toEqual(method === 'HEAD' ? Buffer.alloc(0) : CONTENT);
		});
		it(method + ' serves immutable byte ranges and falls back to full content with If-Range', async () => {
			const part = await request(server.port, method, 'identity', { Range: 'bytes=0-9' }, immutable);
			expect(part.status).toBe(206);
			expect(part.headers['accept-ranges']).toBe('bytes');
			expect(part.headers['content-range']).toBe('bytes 0-9/' + CONTENT.length);
			expect(part.body).toEqual(method === 'HEAD' ? Buffer.alloc(0) : CONTENT.subarray(0, 10));
			const full = await request(server.port, method, 'identity', {
				Range: 'bytes=0-9', 'If-Range': variants.identity.headers.etag
			}, immutable);
			expect(full.status).toBe(200);
			expect(full.headers['content-range']).toBeUndefined();
			expect(full.body).toEqual(method === 'HEAD' ? Buffer.alloc(0) : CONTENT);
		});
		it(method + ' retains immutable wildcard and missing-validator behavior', async () => {
			for (const [value, status] of [['*', 304], [variants.identity.headers.etag, 200], ['W/' + variants.identity.headers.etag, 200]]) {
				const res = await request(server.port, method, 'identity', { 'If-None-Match': value }, immutable);
				expect(res.status).toBe(status);
				expect(res.headers.etag).toBeUndefined();
				expect(res.body).toEqual(status === 304 || method === 'HEAD' ? Buffer.alloc(0) : CONTENT);
			}
		});
	}
});
