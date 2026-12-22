// Static files above the memory limits are streamed from disk by the built
// runtime. They answer as the copy held in memory does: same bytes, validator,
// ranges and negotiated variant.
import { once } from 'node:events';
import { mkdtempSync, readdirSync, readlinkSync, rmSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { hasUWS, startRealRuntime } from './helpers/real-runtime.js';

function send(port, target, headers = {}, method = 'GET') {
	return new Promise((resolve, reject) => {
		const req = request({ host: '127.0.0.1', port, path: target, method, headers, agent: false }, (res) => {
			const chunks = [];
			res.on('data', (chunk) => chunks.push(chunk));
			res.on('end', () => {
				const { date, ...rest } = res.headers;
				resolve({ status: res.statusCode, headers: rest, body: Buffer.concat(chunks) });
			});
			res.on('error', reject);
		});
		req.on('error', reject);
		req.end();
	});
}

(hasUWS ? describe : describe.skip)('static files streamed from disk', () => {
	let server;
	let dir;
	const big = Buffer.from(Array.from({ length: 300 * 1024 + 5 }, (_, i) => Math.imul(i, 2654435761) >>> 24));
	const text = Buffer.from('hello world, '.repeat(8000));

	beforeAll(async () => {
		server = await startRealRuntime({ variant: 'default' });
		dir = mkdtempSync(path.join(tmpdir(), 'uws-static-disk-'));
		writeFileSync(path.join(dir, 'big.bin'), big);
		writeFileSync(path.join(dir, 'doc.txt'), text);
		writeFileSync(path.join(dir, 'doc.txt.br'), zlib.brotliCompressSync(text));
		writeFileSync(path.join(dir, 'doc.txt.gz'), zlib.gzipSync(text));
		const { cacheDir } = await import('./fixture/build/handler/static-assets.js');
		const { staticCache } = await import('./fixture/build/handler/state.js');
		cacheDir(dir, '/disk', false, null, null, { maxFileBytes: 1, maxTotalBytes: 1 });
		cacheDir(dir, '/mem', false);
		expect(staticCache.get('/disk/big.bin').buffer ?? null).toBeNull();
		expect(staticCache.get('/mem/big.bin').buffer.byteLength).toBe(big.length);
	}, 400000);
	afterAll(async () => {
		await server?.stop();
		if (dir) rmSync(dir, { recursive: true, force: true });
	});

	it('answers whole, partial and conditional requests like the copy in memory', async () => {
		const { headers: { etag } } = await send(server.port, '/mem/big.bin');
		const size = big.length;
		const cases = [
			[{}, 200, big],
			[{ range: 'bytes=70000-200000' }, 206, big.subarray(70000, 200001)],
			[{ range: 'bytes=-10' }, 206, big.subarray(size - 10)],
			[{ range: `bytes=${size}-` }, 416, null],
			[{ range: 'bytes=0-9', 'if-range': etag }, 206, big.subarray(0, 10)],
			[{ range: 'bytes=0-9', 'if-range': '"stale"' }, 200, big],
			[{ 'if-none-match': etag }, 304, Buffer.alloc(0)],
			[{ 'if-match': '"stale"' }, 412, null]
		];
		for (const [headers, status, body] of cases) {
			const label = JSON.stringify(headers);
			const disk = await send(server.port, '/disk/big.bin', headers);
			expect(disk.status, label).toBe(status);
			if (body !== null) expect(disk.body.equals(body), label).toBe(true);
			const mem = await send(server.port, '/mem/big.bin', headers);
			expect([disk.status, disk.headers], label).toEqual([mem.status, mem.headers]);
			expect(disk.body.equals(mem.body), label).toBe(true);
			expect(await send(server.port, '/disk/big.bin', headers, 'HEAD'), label)
				.toEqual(await send(server.port, '/mem/big.bin', headers, 'HEAD'));
		}
	});

	it('negotiates the same precompressed variant', async () => {
		for (const [accept, coding] of [
			['gzip, br', 'br'], ['gzip', 'gzip'], ['br;q=0, gzip;q=0.5', 'gzip'], ['br;q=0, gzip;q=0', undefined]
		]) {
			const headers = { 'accept-encoding': accept };
			const disk = await send(server.port, '/disk/doc.txt', headers);
			expect(disk.headers['content-encoding'], accept).toBe(coding);
			expect(disk, accept).toEqual(await send(server.port, '/mem/doc.txt', headers));
		}
	});

	it('closes the file and keeps serving when clients leave in the middle of a download', async () => {
		const large = path.join(dir, 'large.bin');
		writeFileSync(large, Buffer.alloc(24 * 1024 * 1024, 7));
		const { cacheDir } = await import('./fixture/build/handler/static-assets.js');
		cacheDir(dir, '/left', false, null, null, { maxFileBytes: 1, maxTotalBytes: 1 });
		for (let i = 0; i < 10; i++) {
			const socket = connect(server.port, '127.0.0.1');
			socket.write('GET /left/large.bin HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n');
			await once(socket, 'data');
			socket.destroy();
		}
		if (process.platform === 'linux') {
			const open = () => readdirSync('/proc/self/fd').filter((fd) => {
				try { return readlinkSync('/proc/self/fd/' + fd) === large; } catch { return false; }
			}).length;
			await expect.poll(open, { timeout: 5000 }).toBe(0);
		}
		expect((await send(server.port, '/disk/big.bin')).body.equals(big)).toBe(true);
	});
});
