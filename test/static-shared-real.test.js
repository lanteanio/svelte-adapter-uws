// The workers of a cluster serve static files from one copy of their bytes. The
// primary reads it before it starts them.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Worker } from 'node:worker_threads';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildFixtureOnce } from './helpers/fixture-build.js';
import { freePort, hasUWS } from './helpers/real-runtime.js';

const build = fileURLToPath(new URL('./fixture/build/', import.meta.url));

(hasUWS ? describe : describe.skip)('static files of a cluster', () => {
	/** @type {string} */
	let dir;
	beforeAll(() => {
		expect(buildFixtureOnce('default')).toBe(true);
		dir = mkdtempSync(path.join(tmpdir(), 'uws-static-shared-'));
	}, 400000);
	afterAll(() => { if (dir) rmSync(dir, { recursive: true, force: true }); });

	it('are not read by the workers and answer with the bytes on disk', async () => {
		const preload = path.join(dir, 'log-reads.mjs');
		writeFileSync(preload, `
			import fs from 'node:fs';
			import { threadId } from 'node:worker_threads';
			const read = fs.readFileSync;
			fs.readFileSync = (file, ...rest) => {
				if (/[\\\\/]client[\\\\/]/.test(String(file))) fs.writeSync(1, 'read by thread ' + threadId + '\\n');
				return read(file, ...rest);
			};
		`);
		const port = await freePort();
		const child = spawn(process.execPath, ['--import', pathToFileURL(preload).href, path.join(build, 'index.js')], {
			env: { ...process.env, HOST: '127.0.0.1', PORT: String(port), CLUSTER_WORKERS: '2', CLUSTER_MODE: 'acceptor', SSL_CERT: '', SSL_KEY: '' }
		});
		let output = '';
		child.stdout.on('data', (chunk) => { output += chunk; });
		child.stderr.on('data', (chunk) => { output += chunk; });
		const exited = once(child, 'exit');
		try {
			await expect.poll(() => new Set(output.match(/Worker thread \d+ registered/g)).size, { timeout: 30000, message: 'both workers' }).toBe(2);
			const readers = new Set([...output.matchAll(/read by thread (\d+)/g)].map((match) => match[1]));
			expect([...readers]).toEqual([]);

			const asset = readFileSync(path.join(build, 'client/big-asset.txt'));
			const coded = readFileSync(path.join(build, 'client/big-asset.txt.br'));
			// Without keep-alive the requests go round both workers.
			const get = async (/** @type {Record<string, string>} */ headers) => {
				const res = await fetch(`http://127.0.0.1:${port}/big-asset.txt`, { headers: { connection: 'close', 'accept-encoding': 'identity', ...headers } });
				return { status: res.status, range: res.headers.get('content-range'), body: Buffer.from(await res.arrayBuffer()) };
			};
			for (let i = 0; i < 4; i++) {
				expect((await get({})).body.equals(asset)).toBe(true);
				expect((await get({ 'accept-encoding': 'br' })).body.equals(asset)).toBe(true);
				const part = await get({ range: 'bytes=100-299' });
				expect([part.status, part.range]).toEqual([206, `bytes 100-299/${asset.length}`]);
				expect(part.body.equals(asset.subarray(100, 300))).toBe(true);
				expect((await get({ 'accept-encoding': 'br', range: 'bytes=0-9' })).range).toBe(`bytes 0-9/${coded.length}`);
			}
		} finally {
			child.kill('SIGKILL');
			await exited;
		}
	}, 60000);

	it('are read again by a worker when they changed since', async () => {
		const files = ['same.txt', 'longer.txt', 'touched.txt'].map((name) => path.join(dir, 'files', name));
		mkdirSync(path.dirname(files[0]));
		for (const file of files) writeFileSync(file, 'old');
		const root = realpathSync(path.dirname(files[0]));
		const { shareStaticFiles } = await import('./fixture/build/handler/static-files.js');
		const staticFiles = shareStaticFiles([root]);
		writeFileSync(files[1], 'newer');
		writeFileSync(files[2], 'new');
		utimesSync(files[2], new Date(1e12), new Date(1e12));
		const worker = new Worker(`
			const { parentPort, workerData } = require('node:worker_threads');
			const fs = require('node:fs');
			import(workerData.module).then(({ readStaticFile }) => {
				parentPort.postMessage(workerData.files.map((file) => {
					const content = readStaticFile(file, fs.statSync(file));
					return [content.toString(), content.buffer instanceof SharedArrayBuffer];
				}));
			});
		`, { eval: true, workerData: { staticFiles, files: files.map((file) => path.join(root, path.basename(file))), module: new URL('./fixture/build/handler/static-files.js', import.meta.url).href } });
		const [seen] = await once(worker, 'message');
		await worker.terminate();
		expect(seen).toEqual([['old', true], ['newer', false], ['new', false]]);
	});
});
