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
		for (let i = 0; i < 1000; i++) report.over_capacity();
		report.connection_capacity();
		expect(refusals(output).map(({ attributes }) => [attributes.reason, attributes.repeated])).toEqual([['over_capacity', 0], ['connection_capacity', 0]]);
		vi.advanceTimersByTime(60_000);
		expect(refusals(output).slice(2).map(({ attributes }) => [attributes.reason, attributes.repeated, attributes.threadId])).toEqual([['over_capacity', 999, 3]]);
		// A quiet minute writes nothing, and the next refusal is a first one again.
		vi.advanceTimersByTime(60_000);
		report.over_capacity();
		expect(refusals(output).slice(3).map(({ attributes }) => [attributes.reason, attributes.repeated])).toEqual([['over_capacity', 0]]);
	});
});

describe.runIf(hasUWS)('the built server that holds two connections', () => {
	/** @type {import('node:child_process').ChildProcess | undefined} */
	let child;
	afterEach(() => { child?.kill('SIGKILL'); });

	const handshake = 'Connection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n';

	/** Start a build that holds two connections, and take both places. @param {string} variant */
	async function full(variant) {
		expect(buildFixtureOnce(variant)).toBe(true);
		const port = await freePort();
		const env = { ...process.env };
		for (const key of [...EVAL_TIME_ENV, 'VITEST', 'VITEST_WORKER_ID', 'VITEST_POOL_ID']) delete env[key];
		if (env.NODE_ENV === 'test') delete env.NODE_ENV;
		child = spawn(process.execPath, [path.join(fixtureDir, variantOut(variant), 'index.js')], {
			cwd: fixtureDir, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
			env: { ...env, HOST: '127.0.0.1', PORT: String(port), ORIGIN: `http://127.0.0.1:${port}` }
		});
		let output = '';
		for (const stream of [child.stdout, child.stderr]) stream.on('data', (chunk) => { output += chunk; });
		await vi.waitFor(() => expect(output).toContain('Ready for traffic'), { timeout: 30_000 });

		const ask = (/** @type {string} */ head) => new Promise((resolve, reject) => {
			const socket = net.connect(port, '127.0.0.1');
			let text = '';
			socket.on('data', (chunk) => { text += chunk; if (text.includes('\r\n\r\n')) resolve({ socket, text, status: Number(text.slice(9, 12)) }); });
			socket.on('error', reject);
			socket.write(`GET /ws HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nCookie: session=never-in-the-log\r\n${head}\r\n`);
		});
		const held = [await ask(handshake), await ask(handshake)];
		expect(held.map(({ status }) => status)).toEqual([101, 101]);
		expect(refusals(output)).toEqual([]);
		return { ask, held, refused: () => refusals(output) };
	}

	it.each([
		['a WebSocket connection', 'waitingdefault', handshake, 'text/plain'],
		['a plain request to the path', 'waitingdefault', 'Accept: text/plain\r\n', 'text/plain'],
		['somebody who opens the path in a browser while the waiting room is off', 'waitingoff', 'Accept: text/html\r\n', 'text/html']
	])('says why it answers 503 to %s, once and without the client', async (_name, variant, head, type) => {
		const { ask, held, refused } = await full(variant);
		for (let i = 0; i < 3; i++) {
			const { status, text } = await ask(head);
			expect(status).toBe(503);
			expect(text).toMatch(/\r\nretry-after: \d+\r\n/i);
			expect(text.toLowerCase()).toContain(`\r\ncontent-type: ${type}`);
		}
		await vi.waitFor(() => expect(refused()).toHaveLength(1));
		const [record] = refused();
		expect(record).toMatchObject({ severity: 'warn', attributes: { errorId: 'ADAPTER-ERR-UPGRADE-CAPACITY', reason: 'connection_capacity', repeated: 0 } });
		expect(JSON.stringify(record)).not.toMatch(/127\.0\.0\.1|never-in-the-log/);
		for (const { socket } of held) socket.destroy();
	}, 400_000);

	it('shows the waiting room with 200 to somebody who opens the path in a browser, and has nothing to report', async () => {
		const { ask, held, refused } = await full('waitingdefault');
		const { status, text } = await ask('Accept: text/html\r\n');
		expect(status).toBe(200);
		expect(text).toMatch(/\r\ncontent-type: text\/html/i);
		expect(text).not.toMatch(/retry-after/i);
		held[0].socket.destroy();
		await vi.waitFor(async () => expect((await ask('Accept: text/html\r\n')).status).toBe(426));
		expect((await ask(handshake)).status).toBe(101);
		expect((await ask(handshake)).status).toBe(503);
		// The one line is for the last connection.
		await vi.waitFor(() => expect(refused().map(({ attributes }) => attributes.repeated)).toEqual([0]));
		held[1].socket.destroy();
	}, 400_000);
});
