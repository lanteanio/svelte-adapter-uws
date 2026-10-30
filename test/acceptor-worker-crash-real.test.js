// The acceptor primary hands each accepted connection to a worker's loop by
// descriptor, so a worker must be dropped from that hand-off before its loop
// goes away: a connection handed to a loop being torn down takes the primary
// with it (0xC0000005 / 0xC0000409 on Windows, an abort elsewhere). A leaving
// worker asks the primary to drop its descriptor and closes once that is
// confirmed; a worker the primary asks to exit is dropped at the request.
//
// The crash cases run five rounds under a constant connection stream, plain
// and over TLS, because whether a hand-off lands on a dying loop is a race.
// The wedge case holds one worker's loop so the primary's watchdog asks it to
// exit while it cannot answer: from that moment no connection may be handed
// to it.

import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import tls from 'node:tls';
import { fileURLToPath } from 'node:url';
import { WebSocket } from 'ws';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { hasUWS, EVAL_TIME_ENV, freePort, REAL_BOOT_BUDGET_MS } from './helpers/real-runtime.js';
import { buildFixtureOnce } from './helpers/fixture-build.js';
import { findOpenssl, loopbackCertificate } from './helpers/openssl.js';
import { variantOut } from './fixture/variants.js';

const describeUWS = hasUWS ? describe : describe.skip;
const fixtureDir = fileURLToPath(new URL('./fixture', import.meta.url));
const openssl = hasUWS ? findOpenssl() : null;

/** @type {import('node:child_process').ChildProcess | null} */
let child = null;
/** @type {string | null} */
let certDir = null;
afterEach(() => {
	if (child && !child.killed) { try { child.kill('SIGKILL'); } catch { /* gone */ } }
	child = null;
	if (certDir) rmSync(certDir, { recursive: true, force: true });
	certDir = null;
});

/**
 * One request on a fresh connection; resolves with the status line, or null
 * when the connection was refused, cut, or not answered within `ms`.
 * @param {number} port
 * @param {boolean} secure
 * @param {number} [ms]
 * @returns {Promise<string | null>}
 */
function healthz(port, secure, ms = 1000) {
	return new Promise((resolve) => {
		let buf = '';
		const request = 'GET /healthz HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n';
		const sock = secure
			? tls.connect({ port, host: '127.0.0.1', rejectUnauthorized: false }, () => sock.write(request))
			: net.connect(port, '127.0.0.1', () => sock.write(request));
		sock.on('data', (d) => { buf += d.toString('latin1'); });
		sock.on('error', () => {});
		sock.on('close', () => resolve(buf ? buf.slice(0, buf.indexOf('\r\n')) : null));
		sock.setTimeout(ms, () => sock.destroy());
	});
}

/**
 * Boot the workercrash build in acceptor mode.
 * @param {Record<string, string>} settings
 */
async function boot(settings) {
	const port = await freePort();
	const token = randomUUID();
	const env = { ...process.env };
	for (const key of EVAL_TIME_ENV) delete env[key];
	delete env.VITEST; delete env.VITEST_WORKER_ID; delete env.VITEST_POOL_ID;
	if (env.NODE_ENV === 'test') delete env.NODE_ENV;
	Object.assign(env, { HOST: '127.0.0.1', PORT: String(port), CLUSTER_MODE: 'acceptor', WORKER_CRASH_DRILL_TOKEN: token }, settings);
	const proc = spawn(process.execPath, [path.join(fixtureDir, variantOut('workercrash'), 'index.js')], {
		cwd: fixtureDir, stdio: ['ignore', 'pipe', 'pipe'], env, windowsHide: true
	});
	child = proc;
	let output = '';
	proc.stdout.on('data', (chunk) => { output += chunk.toString(); });
	proc.stderr.on('data', (chunk) => { output += chunk.toString(); });
	/** @param {string} name @param {(text: string) => boolean} predicate @param {number} [ms] */
	const waitFor = async (name, predicate, ms = REAL_BOOT_BUDGET_MS) => {
		const deadline = Date.now() + ms;
		while (!predicate(output)) {
			if (proc.exitCode !== null || proc.signalCode !== null || Date.now() > deadline) {
				throw new Error(
					`acceptor wait "${name}" failed (exit ${proc.exitCode}, signal ${proc.signalCode}).\n` +
					`--- last 4000 chars of server output ---\n${output.slice(-4000)}`
				);
			}
			await new Promise((resolve) => setTimeout(resolve, 20));
		}
	};
	return { proc, port, token, waitFor, output: () => output };
}

const registrations = (text) => (text.match(/Worker thread \d+ registered/g) || []).length;
const count = (text, needle) => text.split(needle).length - 1;

/**
 * @param {boolean} secure
 */
async function crashUnderTraffic(secure) {
	const settings = { CLUSTER_WORKERS: '1' };
	if (secure) {
		certDir = mkdtempSync(path.join(tmpdir(), 'adapter-uws-acceptor-tls-'));
		loopbackCertificate(/** @type {string} */ (openssl), certDir);
		Object.assign(settings, { SSL_CERT: path.join(certDir, 'loopback.crt'), SSL_KEY: path.join(certDir, 'loopback.key') });
	}
	const server = await boot(settings);
	await server.waitFor('boot', (text) => registrations(text) >= 1 && text.includes('Acceptor listening'));

	let stop = false;
	const streams = Array.from({ length: 16 }, async () => {
		while (!stop) await healthz(server.port, secure);
	});
	try {
		for (let round = 1; round <= 5; round++) {
			const ws = await new Promise((resolve, reject) => {
				const socket = new WebSocket(`${secure ? 'wss' : 'ws'}://127.0.0.1:${server.port}/ws`, { rejectUnauthorized: false });
				socket.on('open', () => resolve(socket));
				socket.on('error', reject);
			});
			ws.on('error', () => {});
			ws.send(JSON.stringify({ type: 'worker-crash-drill', token: server.token }));
			await server.waitFor('error-reported ' + round, (text) => count(text, 'event=cluster.worker-error') >= round);
			await server.waitFor('replaced ' + round, (text) => registrations(text) >= 1 + round);
			ws.terminate();
			// Connections keep landing on the replacement before the next crash.
			await new Promise((resolve) => setTimeout(resolve, 200));
		}
	} finally {
		stop = true;
		await Promise.all(streams);
	}
	expect(server.proc.exitCode).toBeNull();
	expect(server.proc.signalCode).toBeNull();
	expect(await healthz(server.port, secure)).toBe('HTTP/1.1 200 OK');
	expect(server.output()).toContain('All workers down, acceptor paused until a replacement is ready');
}

describeUWS('acceptor primary while a worker leaves', () => {
	beforeAll(() => { expect(buildFixtureOnce('workercrash')).toBe(true); }, 400000);

	it('survives connections arriving while its only worker crashes, and serves from the replacement', async () => {
		await crashUnderTraffic(false);
	}, REAL_BOOT_BUDGET_MS * 2 + 60000);

	(openssl ? it : it.skip)('does the same over TLS', async () => {
		await crashUnderTraffic(true);
	}, REAL_BOOT_BUDGET_MS * 2 + 60000);

	// The watchdog escalates a worker silent for its 30 s heartbeat timeout,
	// checked every 10 s, so this case waits up to about 40 s by design.
	it('stops handing connections to a wedged worker the moment it asks it to exit', async () => {
		const server = await boot({ CLUSTER_WORKERS: '2' });
		await server.waitFor('boot', (text) => registrations(text) >= 2 && text.includes('Acceptor listening'));
		const ws = await new Promise((resolve, reject) => {
			const socket = new WebSocket(`ws://127.0.0.1:${server.port}/ws`);
			socket.on('open', () => resolve(socket));
			socket.on('error', reject);
		});
		ws.on('error', () => {});
		ws.send(JSON.stringify({ type: 'worker-wedge-drill', token: server.token, ms: 60000 }));
		await server.waitFor('wedged', (text) => text.includes('__WORKER_WEDGE_DRILL_ARMED__'));
		await server.waitFor('exit requested', (text) => /\[primary\] Worker \d+ \(io#\d\) .*asking it to exit/.test(text), 60000);
		// Inside the primary's exit grace: every fresh connection must reach the
		// healthy worker. A hand-off to the wedged one is never answered.
		const answers = [];
		for (let i = 0; i < 10; i++) answers.push(await healthz(server.port, false, 1500));
		ws.terminate();
		expect(answers).toEqual(Array(10).fill('HTTP/1.1 200 OK'));
	}, 120000);
});
