import { spawn } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildFixture } from './build-fixture.js';
import { DEV_PORT, PROD_PORT } from './ports.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const fixtureDir = path.resolve(__dirname, '../fixture');
const coverageDir = process.env.NODE_V8_COVERAGE || path.resolve(__dirname, '../../coverage/e2e-tmp');

// A cold Vite import alone can take over a minute on a busy Windows host.
// Give startup the same budget as a build, measured once across all stages.
export function startServer(script, port, { timeoutMs = 180000, env } = {}) {
	mkdirSync(coverageDir, { recursive: true });

	return new Promise((resolve, reject) => {
		const started = performance.now();
		const proc = spawn(process.execPath, [path.resolve(__dirname, script), String(port)], {
			cwd: fixtureDir,
			stdio: ['pipe', 'pipe', 'pipe', 'ipc'],
			windowsHide: true,
			env: { ...process.env, ...env, NODE_V8_COVERAGE: coverageDir }
		});

		let stage = 'starting Node';
		let output = '';
		let settled = false;
		function status() {
			return `${script} (pid ${proc.pid ?? 'unknown'}, port ${port}, ${Math.round(performance.now() - started)}ms) ${stage}`;
		}

		const timeout = setTimeout(() => {
			fail(`did not start within ${timeoutMs}ms`);
			proc.kill('SIGKILL');
		}, timeoutMs);

		function fail(reason) {
			if (settled) return;
			settled = true;
			clearTimeout(timeout);
			reject(new Error(`${status()}: ${reason}\n${output || '(no child output)'}`));
		}
		function capture(chunk) {
			if (!settled) output = (output + chunk).slice(-8192);
		}
		proc.stdout.on('data', capture);
		proc.stderr.on('data', capture);
		proc.once('error', error => fail(error.message));
		proc.once('close', (code, signal) => fail(`exited with ${signal ?? code}`));

		// The production server prints its address before awaiting the init hook.
		// Only the launcher knows when the full startup promise has resolved.
		proc.on('message', message => {
			if (settled || typeof message?.browserStage !== 'string') return;
			stage = message.browserStage;
			console.log(status());
			if (stage !== 'ready') return;
			settled = true;
			clearTimeout(timeout);
			resolve(proc);
		});
	});
}

export default async function globalSetup() {
	buildFixture();
	const devProc = await startServer('dev-server.js', DEV_PORT);
	try {
		const prodProc = await startServer('prod-server.js', PROD_PORT);
		globalThis.__e2eServers = [devProc, prodProc];
	} catch (error) {
		devProc.stdin.end();
		throw error;
	}
}
