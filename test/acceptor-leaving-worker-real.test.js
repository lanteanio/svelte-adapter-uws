// A worker that starts leaving while it is still booting must never be
// registered with the acceptor. Here it crashes during its init hook while
// the primary's loop is stalled, so its detach stays unanswered while init,
// warmup and boot run to the end; a descriptor registered then
// would hand connections to a closing App, and with no other worker would
// start the acceptor on it. The replacement is the only worker that may
// register.

import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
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
/** @type {string | null} */
let dir = null;
afterEach(() => {
	if (child && !child.killed) { try { child.kill('SIGKILL'); } catch { /* gone */ } }
	child = null;
	if (dir) rmSync(dir, { recursive: true, force: true });
	dir = null;
});

describeUWS('a worker leaving during boot', () => {
	beforeAll(() => { expect(buildFixtureOnce('bootcrash')).toBe(true); }, 400000);

	it('is never registered with the acceptor, and the replacement serves', async () => {
		dir = mkdtempSync(path.join(tmpdir(), 'adapter-uws-boot-crash-'));
		const port = await freePort();
		const env = { ...process.env };
		for (const key of EVAL_TIME_ENV) delete env[key];
		delete env.VITEST; delete env.VITEST_WORKER_ID; delete env.VITEST_POOL_ID;
		if (env.NODE_ENV === 'test') delete env.NODE_ENV;
		Object.assign(env, {
			HOST: '127.0.0.1', PORT: String(port), CLUSTER_WORKERS: '1', CLUSTER_MODE: 'acceptor',
			BOOT_CRASH_MARKER: path.join(dir, 'crashed'), PRIMARY_STALL_MS: '1500'
		});
		const proc = spawn(process.execPath, [path.join(fixtureDir, variantOut('bootcrash'), 'index.js')], {
			cwd: fixtureDir, stdio: ['ignore', 'pipe', 'pipe'], env, windowsHide: true
		});
		child = proc;
		let output = '';
		proc.stdout.on('data', (chunk) => { output += chunk.toString(); });
		proc.stderr.on('data', (chunk) => { output += chunk.toString(); });
		const registrations = (text) => (text.match(/Worker thread \d+ registered/g) || []).length;
		const deadline = Date.now() + REAL_BOOT_BUDGET_MS;
		while (!(output.includes('event=cluster.worker-error') && registrations(output) >= 1 && output.includes('Acceptor listening'))) {
			if (proc.exitCode !== null || proc.signalCode !== null || Date.now() > deadline) {
				throw new Error(`boot crash run ended early (exit ${proc.exitCode}, signal ${proc.signalCode}).\n--- output ---\n${output.slice(-4000)}`);
			}
			await new Promise((resolve) => setTimeout(resolve, 20));
		}
		// Long enough for a late registration of the crashed worker to show.
		await new Promise((resolve) => setTimeout(resolve, 1000));
		expect(output).toContain('__BOOT_CRASH__');
		expect(registrations(output), output.slice(-3000)).toBe(1);
		const health = await fetch(`http://127.0.0.1:${port}/healthz`);
		expect(health.status).toBe(200);
		await health.arrayBuffer();
		expect(proc.exitCode).toBeNull();
		expect(proc.signalCode).toBeNull();
	}, REAL_BOOT_BUDGET_MS * 2 + 30000);
});
