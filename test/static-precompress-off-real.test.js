import { readFileSync, writeFileSync, rmSync } from 'node:fs';
import { gzipSync } from 'node:zlib';
import { expect, it } from 'vitest';
import { buildFixtureOnce } from './helpers/fixture-build.js';
import { hasUWS, startRealRuntime } from './helpers/real-runtime.js';
import { variantOut } from './fixture/variants.js';

it.runIf(hasUWS)('serves a file and its gzip sibling by name with precompression off', async () => {
	expect(buildFixtureOnce('noprecompress')).toBe(true);
	const clientDir = new URL('./fixture/' + variantOut('noprecompress') + '/client/', import.meta.url);
	const file = new URL('test.txt', clientDir);
	const archive = new URL('test.txt.gz', clientDir);
	const plain = readFileSync(file);
	const compressed = gzipSync(plain);
	// A user-supplied artifact in the built client directory, present when the
	// production handler indexes the directory at startup.
	writeFileSync(archive, compressed);
	let server;
	try {
		server = await startRealRuntime({ variant: 'noprecompress' });
		for (const [name, bytes] of [['test.txt', plain], ['test.txt.gz', compressed]]) {
			const res = await fetch(server.httpUrl + '/' + name, { headers: { 'accept-encoding': 'gzip' } });
			expect(res.status).toBe(200);
			expect(res.headers.get('content-encoding')).toBeNull();
			expect(Buffer.from(await res.arrayBuffer())).toEqual(bytes);
		}
	} finally {
		try {
			await server?.stop();
		} finally {
			rmSync(archive, { force: true });
		}
	}
}, 400000);
