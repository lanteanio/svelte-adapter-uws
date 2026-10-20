// The production metrics hook publishes heap_used_ratio only while a memory
// wall is known. V8 always reports an engine heap limit, so the built runtime
// boots in a child process whose node:v8 and node:fs report no engine limit
// and a cgroup memory.max this suite controls (helpers/memory-wall-runtime-
// child.mjs). Everything between those inputs and the registry is the shipped
// code, read both from the app's registry over /metrics and from the worker's
// metrics mirror.

import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { fileURLToPath } from 'node:url';
import { beforeAll, describe, expect, it } from 'vitest';
import { buildFixtureOnce } from './helpers/fixture-build.js';
import { EVAL_TIME_ENV, hasUWS } from './helpers/real-runtime.js';

const childPath = fileURLToPath(new URL('./helpers/memory-wall-runtime-child.mjs', import.meta.url));

async function freePort() {
	const reservation = createServer();
	reservation.listen(0, '127.0.0.1');
	await once(reservation, 'listening');
	const { port } = reservation.address();
	await new Promise((resolve) => reservation.close(resolve));
	return port;
}

(hasUWS ? describe : describe.skip)('heap_used_ratio in the built runtime', () => {
	beforeAll(() => { expect(buildFixtureOnce('metricswall')).toBe(true); }, 400000);

	it('publishes no sample while neither wall is known, then follows a cgroup limit as it comes and goes', async () => {
		const port = await freePort();
		const env = { ...process.env };
		for (const name of EVAL_TIME_ENV) delete env[name];
		delete env.SOCKET_PATH;
		delete env.NOTIFY_SOCKET;
		Object.assign(env, { HOST: '127.0.0.1', PORT: String(port), ORIGIN: 'http://localhost' });
		const child = spawn(process.execPath, [childPath], { env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
		let output = '';
		child.stdout.on('data', (chunk) => { output += chunk; });
		child.stderr.on('data', (chunk) => { output += chunk; });
		let nextId = 0;
		const ask = (message = {}) => new Promise((resolve, reject) => {
			const id = ++nextId;
			const onMessage = (reply) => { if (reply.id === id) { child.off('message', onMessage); resolve(reply.samples); } };
			child.on('message', onMessage);
			child.send({ ...message, id }, (error) => { if (error) reject(error); });
		});
		const mirrored = async () => (await ask()).filter((sample) => sample.name === 'heap_used_ratio').map((sample) => sample.value);
		const stamp = async () => (await ask()).find((sample) => sample.name === 'pressure_sample_timestamp_seconds')?.value ?? 0;
		const scrape = async () => {
			const text = await (await fetch(`http://127.0.0.1:${port}/metrics`)).text();
			const line = text.split('\n').find((entry) => entry.startsWith('heap_used_ratio '));
			return line === undefined ? undefined : Number(line.slice('heap_used_ratio '.length));
		};
		try {
			await expect.poll(() => output.includes('Ready for traffic'), { timeout: 20000 }).toBe(true);
			// Two sampler ticks, so a sample the first one wrote cannot be missed.
			await expect.poll(stamp, { timeout: 10000 }).toBeGreaterThan(0);
			const first = await stamp();
			await expect.poll(stamp, { timeout: 10000 }).toBeGreaterThan(first);
			expect(await mirrored()).toEqual([]);
			expect(await scrape()).toBeUndefined();

			// A 64 GiB container limit: a small ratio, but a measured one.
			await ask({ memoryMax: String(64 * 1024 ** 3) });
			await expect.poll(scrape, { timeout: 10000 }).toBeGreaterThan(0);
			expect(await scrape()).toBeLessThan(1);
			expect(await mirrored()).toHaveLength(1);

			await ask({ memoryMax: 'max' });
			await expect.poll(scrape, { timeout: 10000 }).toBeUndefined();
			expect(await mirrored()).toEqual([]);
		} finally {
			if (child.exitCode === null && child.signalCode === null) {
				const exited = once(child, 'exit');
				child.kill('SIGKILL');
				await exited;
			}
		}
	}, 60000);
});
