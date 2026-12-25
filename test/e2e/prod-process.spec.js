import { test, expect } from '@playwright/test';
import { readFileSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { BUILD_DIR, startServer } from './server-process.js';

test.describe('static file validators across restarts', () => {
	test('the ETag follows the content of the file, not its date', async () => {
		const file = path.join(BUILD_DIR, 'client', 'test.txt');
		const original = readFileSync(file);
		const { atime, mtime } = statSync(file);
		const tagOf = async (held) => {
			const server = await startServer();
			try {
				const res = await fetch(`http://127.0.0.1:${server.port}/test.txt`, { headers: held ? { 'if-none-match': held } : {} });
				await res.arrayBuffer();
				expect(res.headers.get('last-modified')).toBeNull();
				return { status: res.status, etag: res.headers.get('etag') };
			} finally {
				await server.stop();
			}
		};
		try {
			const first = await tagOf();
			expect(first.status).toBe(200);
			utimesSync(file, new Date(1e12), new Date(1e12));
			expect(await tagOf(first.etag)).toEqual({ status: 304, etag: first.etag });

			const changed = Buffer.from(original);
			changed[0] ^= 1;
			writeFileSync(file, changed);
			utimesSync(file, atime, mtime);
			const second = await tagOf(first.etag);
			expect(second.status).toBe(200);
			expect(second.etag).not.toBe(first.etag);
		} finally {
			writeFileSync(file, original);
			utimesSync(file, atime, mtime);
		}
	});
});
