// Every 503 leaves its reason in the log, without WS_DEBUG and without
// anything about the client: the built server with two places.

import { spawn } from 'node:child_process';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseDiagnostic } from '../src/runtime/diagnostic.js';
import { createRefusedUpgradeReport } from '../src/runtime/utils/refused-upgrades.js';
import { variantOut } from './fixture/variants.js';
import { buildFixtureOnce } from './helpers/fixture-build.js';
import { EVAL_TIME_ENV, freePort, hasUWS } from './helpers/real-runtime.js';

const EVENT = 'runtime.websocket-upgrade.capacity';
const fixtureDir = fileURLToPath(new URL('./fixture', import.meta.url));

/** @param {string} output */
const refusals = (output) => output.split(/\r?\n/).map((line) => parseDiagnostic(line)?.record).filter((record) => record?.event === EVENT);

describe('the report of refused upgrades', () => {
	afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

	it('writes the first refusal of each reason and then the number of the others', () => {
		vi.useFakeTimers();
		let output = '';
		vi.spyOn(console, 'warn').mockImplementation((line) => { output += line + '\n'; });
		const report = createRefusedUpgradeReport(3);
		for (let i = 0; i < 1000; i++) report('over_capacity');
		report('connection_capacity');
		expect(refusals(output).map(({ attributes }) => [attributes.reason, attributes.repeated])).toEqual([['over_capacity', 0], ['connection_capacity', 0]]);
		vi.advanceTimersByTime(60_000);
		expect(refusals(output).slice(2).map(({ attributes }) => [attributes.reason, attributes.repeated, attributes.threadId])).toEqual([['over_capacity', 999, 3]]);
	});
});

describe.runIf(hasUWS)('the built server that holds two connections', () => {
	/** @type {import('node:child_process').ChildProcess | undefined} */
	let child;
	afterEach(() => { child?.kill('SIGKILL'); });

	const handshake = 'Connection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n';

	it.each([
		['a WebSocket connection', handshake],
		['somebody who opens the path in a browser', 'Accept: text/plain\r\n']
	])('says why it answers 503 to %s, once and without the client', async (_name, refused) => {
		expect(buildFixtureOnce('waitingdefault')).toBe(true);
		const port = await freePort();
		const env = { ...process.env };
		for (const key of [...EVAL_TIME_ENV, 'VITEST', 'VITEST_WORKER_ID', 'VITEST_POOL_ID']) delete env[key];
		if (env.NODE_ENV === 'test') delete env.NODE_ENV;
		child = spawn(process.execPath, [path.join(fixtureDir, variantOut('waitingdefault'), 'index.js')], {
			cwd: fixtureDir, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
			env: { ...env, HOST: '127.0.0.1', PORT: String(port), ORIGIN: `http://127.0.0.1:${port}` }
		});
		let output = '';
		for (const stream of [child.stdout, child.stderr]) stream.on('data', (chunk) => { output += chunk; });
		await vi.waitFor(() => expect(output).toContain('Ready for traffic'), { timeout: 30_000 });

		const ask = (head) => new Promise((resolve, reject) => {
			const socket = net.connect(port, '127.0.0.1');
			let text = '';
			socket.on('data', (chunk) => { text += chunk; if (text.includes('\r\n\r\n')) resolve({ socket, text }); });
			socket.on('error', reject);
			socket.write(`GET /ws HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nCookie: session=never-in-the-log\r\n${head}\r\n`);
		});
		const held = [await ask(handshake), await ask(handshake)];
		expect(held.map(({ text }) => text.slice(9, 12))).toEqual(['101', '101']);
		expect(refusals(output)).toEqual([]);

		for (let i = 0; i < 3; i++) expect((await ask(refused)).text).toMatch(/^HTTP\/1\.1 503 /);
		await vi.waitFor(() => expect(refusals(output)).toHaveLength(1));
		const [record] = refusals(output);
		expect(record).toMatchObject({ severity: 'warn', attributes: { errorId: 'ADAPTER-ERR-UPGRADE-CAPACITY', reason: 'connection_capacity', repeated: 0 } });
		expect(JSON.stringify(record)).not.toMatch(/127\.0\.0\.1|never-in-the-log/);
		for (const { socket } of held) socket.destroy();
	}, 400_000);
});
