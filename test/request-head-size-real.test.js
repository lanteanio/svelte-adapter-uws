// The size of a request head the built server takes. uWebSockets.js reads its
// limit from the environment once, when it is loaded, so each case is a process
// of its own. The fixture has the envPrefix UWS_, which that variable starts with.

import { spawn } from 'node:child_process';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { buildFixtureOnce } from './helpers/fixture-build.js';
import { freePort, hasUWS } from './helpers/real-runtime.js';
import { variantOut } from './fixture/variants.js';

const entry = fileURLToPath(new URL(path.posix.join('fixture', variantOut('uwsprefix'), 'index.js'), import.meta.url));

describe.runIf(hasUWS)('size of a request head', () => {
	/** @type {import('node:child_process').ChildProcess | undefined} */
	let child;
	beforeAll(() => { expect(buildFixtureOnce('uwsprefix')).toBe(true); }, 400000);
	afterEach(() => { child?.kill('SIGKILL'); });

	/** Start the server and wait until it is ready or has stopped. */
	async function start(settings) {
		const port = await freePort();
		const env = { ...process.env, UWS_HOST: '127.0.0.1', UWS_PORT: String(port) };
		delete env.UWS_HTTP_MAX_HEADERS_SIZE;
		delete env.NODE_ENV;
		child = spawn(process.execPath, [entry], { env: { ...env, ...settings }, stdio: ['ignore', 'pipe', 'pipe'] });
		let output = '';
		child.stdout.on('data', (chunk) => { output += chunk; });
		child.stderr.on('data', (chunk) => { output += chunk; });
		let code = null;
		child.on('close', (exit) => { code = exit; });
		const ready = () => fetch(`http://127.0.0.1:${port}/readyz`).then((answer) => answer.ok, () => false);
		await expect.poll(async () => code !== null || await ready(), { timeout: 30000 }).toBe(true);
		return { port, code, output };
	}

	/** The status of an answer to a head of exactly `size` bytes. */
	async function status(port, size, target = '/', headers = 'Connection: close\r\n') {
		const start = `GET ${target} HTTP/1.1\r\nHost: 127.0.0.1\r\n${headers}Cookie: session=`;
		const head = start + 'x'.repeat(size - start.length - 4) + '\r\n\r\n';
		const socket = net.connect(port, '127.0.0.1', () => socket.write(head));
		socket.setTimeout(5000, () => socket.destroy(new Error('no answer')));
		for await (const chunk of socket) return Number(String(chunk).slice(9, 12));
	}
	const upgrade = 'Upgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n';

	it.each([
		['nothing set', {}, 16384],
		['two workers', { UWS_CLUSTER_WORKERS: '2' }, 16384],
		['an empty value', { UWS_HTTP_MAX_HEADERS_SIZE: '' }, 16384],
		['a value of the operator', { UWS_HTTP_MAX_HEADERS_SIZE: '32768' }, 32768]
	])('with %s', async (_name, settings, limit) => {
		const { port, code, output } = await start(settings);
		expect(code, output).toBe(null);
		expect([await status(port, limit), await status(port, limit + 1)]).toEqual([200, 400]);
		expect([await status(port, limit, '/ws', upgrade), await status(port, limit + 1, '/ws', upgrade)]).toEqual([101, 400]);
	}, 60000);

	it.each(['16k', '0', '-1', '1.5', ' 16384', '4294967296'])('does not start with %j', async (value) => {
		const { code, output } = await start({ UWS_HTTP_MAX_HEADERS_SIZE: value });
		expect(code).toBe(1);
		expect(output).toContain('UWS_HTTP_MAX_HEADERS_SIZE must be a positive whole number');
	}, 60000);
});
