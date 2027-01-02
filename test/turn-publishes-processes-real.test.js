// The publishes of a busy turn in servers of their own: with two workers, with TLS,
// with a burst for a reader in another process, and at the end of the server.

import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { variantOut } from './fixture/variants.js';
import { buildFixtureOnce } from './helpers/fixture-build.js';
import { findOpenssl, loopbackCertificate } from './helpers/openssl.js';
import { freePort, hasUWS } from './helpers/real-runtime.js';
import { openTurnClient, playRandom } from './helpers/turn-client.js';

const fixture = fileURLToPath(new URL('./fixture', import.meta.url));
const HOIST = ['batch', 'batch.hoist:1'];
const openssl = findOpenssl();
const events = (/** @type {number} */ count, topic = 't0') => Array.from({ length: count }, (_, n) => `${topic} ${n}`);

/** The JSON of every frame in what a server sent. @param {Buffer} bytes */
function* framesIn(bytes) {
	for (let at = 0; at < bytes.length;) {
		let size = bytes[at + 1], start = at + 2;
		if (size === 126) { size = bytes.readUInt16BE(start); start += 2; } else if (size === 127) { size = Number(bytes.readBigUInt64BE(start)); start += 8; }
		yield JSON.parse(bytes.toString('utf8', start, start + size));
		at = start + size;
	}
}

describe.runIf(hasUWS)('publishes of one turn in a server process', () => {
	/** @type {import('node:child_process').ChildProcess | undefined} */
	let child;
	/** @type {any[]} */
	let open = [];
	let output = '';

	beforeAll(() => { expect(buildFixtureOnce('turnpublishes')).toBe(true); }, 400_000);
	afterEach(() => {
		for (const client of open) client.close();
		open = [];
		child?.kill('SIGKILL');
	});

	/** @param {Record<string, string>} [more] */
	async function boot(more = {}) {
		const port = await freePort();
		const env = { ...process.env, HOST: '127.0.0.1', PORT: String(port), NODE_ENV: 'production', ...more };
		delete env.VITEST;
		output = '';
		child = spawn(process.execPath, [path.join(variantOut('turnpublishes'), 'index.js')], { cwd: fixture, env, windowsHide: true });
		for (const stream of [child.stdout, child.stderr]) stream?.on('data', (chunk) => { output += chunk; });
		const url = `${more.SSL_CERT ? 'wss' : 'ws'}://127.0.0.1:${port}/ws`;
		for (const until = Date.now() + 30_000; ; await new Promise((resolve) => setTimeout(resolve, 50))) {
			try { (await openTurnClient(url, { options: { rejectUnauthorized: false } })).close(); return url; }
			catch (error) { if (Date.now() > until || child.exitCode !== null) throw new Error('no server: ' + output, { cause: error }); }
		}
	}

	/** @param {string} url @param {any} more */
	async function client(url, more) {
		const one = await openTurnClient(url, more);
		open.push(one);
		one.worker = one.control.find((/** @type {any} */ { kind }) => kind === 'named')?.data;
		return one;
	}

	it('reach the readers of every worker in order', async () => {
		const url = await boot({ CLUSTER_WORKERS: '2' });
		/** @type {any[]} */
		const readers = [];
		const kinds = () => new Set(readers.map(({ worker, kind }) => worker + ' ' + kind)).size;
		while (kinds() < 4) {
			// Windows hands the connections to both workers in turn: every third is not in step with that.
			const kind = readers.length % 3 === 0 ? 'single' : 'batch';
			readers.push(Object.assign(await client(url, { name: 'r' + readers.length, topics: ['t0'], caps: kind === 'batch' ? HOIST : undefined }), { kind }));
		}
		const driver = await client(url, {});
		driver.send({ all: 400 });
		for (const one of readers) {
			await one.until(() => one.got.length >= 400);
			expect(one.got).toEqual(events(400));
			expect(one.frames.some((/** @type {number} */ size) => size > 1)).toBe(one.kind === 'batch');
		}
	}, 60_000);

	it.skipIf(openssl === null)('keep their order over TLS', async () => {
		const folder = mkdtempSync(path.join(tmpdir(), 'turn-publishes-'));
		try {
			loopbackCertificate(/** @type {string} */ (openssl), folder);
			const url = await boot({ SSL_CERT: path.join(folder, 'loopback.crt'), SSL_KEY: path.join(folder, 'loopback.key') });
			for (let seed = 100; seed < 110; seed++) expect((await playRandom(url, seed, { rejectUnauthorized: false })).wrong, 'seed ' + seed).toEqual([]);
			const options = { rejectUnauthorized: false };
			const readers = [await client(url, { name: 'a', topics: ['t0'], options }), await client(url, { name: 'b', topics: ['t0'], options, caps: HOIST })];
			(await client(url, { options })).send({ all: 2000, size: 300 });
			for (const one of readers) {
				await one.until(() => one.got.filter((/** @type {string} */ line) => !line.includes('left')).length >= 2000);
				expect(one.got.filter((/** @type {string} */ line) => !line.includes('left'))).toEqual(events(2000));
			}
		} finally { rmSync(folder, { recursive: true, force: true }); }
	}, 60_000);

	// The reader is this process. Where it gets no processor for a while it loses
	// messages with any server, so it may try again.
	it.each([['and nothing else', false], ['and something for the same reader', true]])('do not overrun a reader with one large burst %s', { timeout: 60_000, retry: 3 }, async (_name, sends) => {
		const url = await boot();
		const readers = await Promise.all([undefined, HOIST].map(async (caps, i) => {
			const one = await client(url, { name: 'r' + i, topics: ['t0'], caps });
			// Only take the bytes in, so that the reader is no slower than a browser.
			/** @type {Buffer[]} */
			const chunks = [];
			one.ws._socket.removeAllListeners('data');
			one.ws._socket.on('data', (/** @type {Buffer} */ chunk) => { chunks.push(chunk); });
			one.ws._socket.resume();
			return { one, chunks };
		}));
		const driver = await client(url, {});
		// 12 MB: more than the buffers of the system and of the server take.
		driver.send({ all: 12_000, size: 1000 });
		// A send first hands a socket all it waits for.
		for (const { one, chunks } of sends ? [] : readers) await one.until(() => Buffer.concat(chunks.slice(-2)).includes('"n":11999'), 20_000);
		driver.send({ steps: readers.map((_, i) => ['send', 'r' + i, '', 'end']) });
		for (const { one, chunks } of readers) {
			await one.until(() => Buffer.concat(chunks.slice(-2)).includes('"own"'), 3000);
			const numbers = [];
			for (const frame of framesIn(Buffer.concat(chunks))) for (const event of frame.events ?? [frame]) if ((event.topic ?? frame.topic) === 't0') numbers.push(event.data.n);
			expect(numbers.length).toBe(12_000);
			expect(numbers.every((n, i) => n === i)).toBe(true);
		}
	});

	// A process of Windows ends at once with a signal.
	for (const workers of process.platform === 'win32' ? [] : ['', '2']) {
		it(`all arrive before a server under load ends${workers ? ', with two workers' : ''}`, async () => {
			const url = await boot(workers ? { CLUSTER_WORKERS: workers } : {});
			/** @type {any[]} */
			const readers = [];
			while (readers.length < 4 || new Set(readers.map(({ worker }) => worker)).size < Number(workers || 1)) {
				readers.push(await client(url, { name: 'r' + readers.length, topics: ['load', 'bye'], caps: readers.length % 2 === 0 ? undefined : HOIST }));
			}
			for (const worker of new Set(readers.map((one) => one.worker))) readers.find((one) => one.worker === worker).send({ load: true });
			for (const one of readers) await one.until(() => one.got.length > 2000, 15_000);
			child?.kill('SIGTERM');
			for (const one of readers) {
				await one.until(() => one.closed, 15_000);
				expect(one.got.at(-1)).toBe('closed 1001');
				const load = one.got.slice(0, -201), from = Number(load[0].split(' ')[1]);
				expect(one.got.slice(-201, -1)).toEqual(events(200, 'bye'));
				expect(load).toEqual(Array.from({ length: load.length }, (_, i) => 'load ' + (from + i)));
			}
			// All readers of a worker got the same last one.
			for (const worker of new Set(readers.map((one) => one.worker))) expect(new Set(readers.filter((one) => one.worker === worker).map((one) => one.got.at(-202))).size).toBe(1);
		}, 60_000);
	}
});
