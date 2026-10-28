import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { beforeAll, describe, expect, it } from 'vitest';
import { EVAL_TIME_ENV, hasUWS } from './helpers/real-runtime.js';
import { buildFixtureOnce } from './helpers/fixture-build.js';

const fixtureDir = fileURLToPath(new URL('./fixture/', import.meta.url));
const builtEntry = fileURLToPath(new URL('./fixture/build/index.js', import.meta.url));

(hasUWS ? describe : describe.skip)('the logged listen address', () => {
	beforeAll(() => {
		expect(buildFixtureOnce()).toBe(true);
	}, 400000);

	it.each(['single', 'acceptor'])('serves HTTP at the reported ephemeral port in %s mode', async (mode) => {
		const env = { ...process.env };
		for (const key of EVAL_TIME_ENV) delete env[key];
		Object.assign(env, { HOST: '127.0.0.1', PORT: '0', CLUSTER_WORKERS: mode === 'single' ? '' : '2', CLUSTER_MODE: 'acceptor' });
		const child = spawn(process.execPath, [builtEntry], { cwd: fixtureDir, env, stdio: ['ignore', 'pipe', 'pipe'] });
		let output = '';
		try {
			const address = await new Promise((resolve, reject) => {
				const finish = (error, value) => {
					clearTimeout(deadline);
					child.stdout.off('data', scan);
					child.stderr.off('data', scan);
					child.off('error', fail);
					child.off('exit', exited);
					if (error) reject(error); else resolve(value);
				};
				const fail = error => finish(error);
				const exited = code => finish(new Error(`server exited ${code}: ${output}`));
				const scan = chunk => {
					output += String(chunk);
					const match = output.match(mode === 'single'
						? /\] Listening on (http:\/\/127\.0\.0\.1:\d+)/
						: /\] Acceptor listening on (http:\/\/127\.0\.0\.1:\d+)/);
					if (match) finish(null, match[1]);
				};
				const deadline = setTimeout(() => finish(new Error(`listen deadline: ${output}`)), 30000);
				child.stdout.on('data', scan);
				child.stderr.on('data', scan);
				child.once('error', fail);
				child.once('exit', exited);
			});
			expect(Number(new URL(address).port)).toBeGreaterThan(0);
			const response = await fetch(address, { signal: AbortSignal.timeout(10000) });
			expect(response.status).toBe(200);
			expect(await response.text()).toContain('hello from ssr');
		} finally {
			if (child.exitCode === null && child.signalCode === null) {
				const exited = once(child, 'exit', { signal: AbortSignal.timeout(5000) });
				child.kill('SIGKILL');
				await exited;
			}
		}
	}, 45000);
});
