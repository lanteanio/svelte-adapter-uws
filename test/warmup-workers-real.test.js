// Every worker that serves requests warms before it takes any: the single
// process, and each io worker of an acceptor cluster, which serves through
// connections the primary hands it rather than a socket of its own. The
// fixture warms a probe route that records, per worker, whether each request
// it answered was the boot warmup render, so the first real request a worker
// serves shows whether the warm render came first. The same record pins
// platform.isWarmupRequest from both sides: true for the warmup render, false
// for a real client's request. platform.ready is the opposite of it here.

import { spawn } from 'node:child_process';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { hasUWS, EVAL_TIME_ENV, freePort, REAL_BOOT_BUDGET_MS } from './helpers/real-runtime.js';
import { buildFixtureOnce } from './helpers/fixture-build.js';
import { variantOut } from './fixture/variants.js';

const describeUWS = hasUWS ? describe : describe.skip;
const fixtureDir = fileURLToPath(new URL('./fixture', import.meta.url));

/** @type {import('node:child_process').ChildProcess | null} */
let child = null;
afterEach(() => {
	if (child && !child.killed) { try { child.kill('SIGKILL'); } catch { /* gone */ } }
	child = null;
});

/**
 * @param {Record<string, string>} settings
 */
async function boot(settings) {
	const port = await freePort();
	const env = { ...process.env };
	for (const key of EVAL_TIME_ENV) delete env[key];
	delete env.VITEST; delete env.VITEST_WORKER_ID; delete env.VITEST_POOL_ID;
	if (env.NODE_ENV === 'test') delete env.NODE_ENV;
	Object.assign(env, { HOST: '127.0.0.1', PORT: String(port) }, settings);
	const proc = spawn(process.execPath, [path.join(fixtureDir, variantOut('warmupprobe'), 'index.js')], {
		cwd: fixtureDir, stdio: ['ignore', 'pipe', 'pipe'], env, windowsHide: true
	});
	child = proc;
	let output = '';
	proc.stdout.on('data', (chunk) => { output += chunk.toString(); });
	proc.stderr.on('data', (chunk) => { output += chunk.toString(); });
	/** @param {string} name @param {(text: string) => boolean} predicate */
	const waitFor = async (name, predicate) => {
		const deadline = Date.now() + REAL_BOOT_BUDGET_MS;
		while (!predicate(output)) {
			if (proc.exitCode !== null || proc.signalCode !== null || Date.now() > deadline) {
				throw new Error(`wait "${name}" failed (exit ${proc.exitCode}, signal ${proc.signalCode}).\n--- output ---\n${output.slice(-4000)}`);
			}
			await new Promise((resolve) => setTimeout(resolve, 20));
		}
	};
	return { port, waitFor, output: () => output };
}

/**
 * One request on a connection of its own, so an acceptor cluster hands each
 * one to a worker afresh.
 * @param {number} port
 * @returns {Promise<{ thread: number, seen: Array<{ warmup: boolean, ready: boolean }> }>}
 */
function probe(port) {
	return new Promise((resolve, reject) => {
		const req = http.get({ host: '127.0.0.1', port, path: '/warmup-probe', agent: false, headers: { connection: 'close' } }, (res) => {
			let body = '';
			res.setEncoding('utf8');
			res.on('data', (chunk) => { body += chunk; });
			res.on('end', () => {
				try { resolve(JSON.parse(body)); } catch (error) { reject(new Error(`status ${res.statusCode}: ${body.slice(0, 200)}`)); }
			});
		});
		req.on('error', reject);
	});
}

const rendered = { warmup: true, ready: false };
const served = { warmup: false, ready: true };

describeUWS('boot warmup on every serving worker', () => {
	beforeAll(() => { expect(buildFixtureOnce('warmupprobe')).toBe(true); }, 400000);

	it('tags the single-process warmup render and no real request', async () => {
		const server = await boot({});
		await server.waitFor('ready', (text) => text.includes('Ready for traffic'));
		expect(server.output()).toContain('Warmed 2 SSR path(s) before readiness');
		const first = await probe(server.port);
		expect(first.seen).toEqual([rendered, served]);
		const second = await probe(server.port);
		expect(second.seen).toEqual([rendered, served, served]);
	}, REAL_BOOT_BUDGET_MS * 2 + 30000);

	it('warms each acceptor io worker before it serves its first request', async () => {
		const server = await boot({ CLUSTER_WORKERS: '2', CLUSTER_MODE: 'acceptor' });
		const registrations = (text) => (text.match(/Worker thread \d+ registered/g) || []).length;
		await server.waitFor('registered', (text) => registrations(text) >= 2 && text.includes('Acceptor listening'));

		const threads = new Set();
		for (let i = 0; i < 8; i++) {
			const answer = await probe(server.port);
			threads.add(answer.thread);
			// The worker's own record: the warm render first, then only real requests.
			expect(answer.seen[0], `thread ${answer.thread}`).toEqual(rendered);
			for (const entry of answer.seen.slice(1)) expect(entry, `thread ${answer.thread}`).toEqual(served);
			expect(answer.seen.length).toBeGreaterThanOrEqual(2);
		}
		expect(threads.size).toBe(2);
		expect((server.output().match(/Warmed 2 SSR path\(s\) before readiness/g) || []).length).toBe(2);
	}, REAL_BOOT_BUDGET_MS * 2 + 30000);
});
