import { once } from 'node:events';
import { beforeAll, describe, expect, it } from 'vitest';
import { startServer } from './e2e/global-setup.js';
import { buildFixtureOnce } from './helpers/fixture-build.js';
import { freePort, hasUWS } from './helpers/real-runtime.js';

it('reports the launcher and its stderr on an early exit', async () => {
	await expect(startServer('dev-server.js', 0)).rejects.toThrow(
		/dev-server\.js .*port 0.*exited with 1[\s\S]*dev-server: pass a port/
	);
}, 30000);

(hasUWS ? describe : describe.skip)('browser setup with the built server', () => {
	beforeAll(() => {
		expect(buildFixtureOnce('default')).toBe(true);
	});

	it('waits for init after the server prints its listening address', async () => {
		const port = await freePort();
		const server = await startServer('prod-server.js', port, { env: { SLOW_INIT_MS: '1500' } });
		try {
			const response = await fetch(`http://127.0.0.1:${port}/readyz`, { method: 'HEAD' });
			expect(response.status).toBe(200);
		} finally {
			server.stdin.end();
			expect(await once(server, 'close')).toEqual([0, null]);
		}
	}, 210000);

	it('identifies a stalled server even after the socket binds', async () => {
		const port = await freePort();
		const failure = await startServer('prod-server.js', port, {
			timeoutMs: 10000,
			env: { SLOW_INIT_MS: '60000' }
		}).then(server => {
			server.kill('SIGKILL');
			throw new Error('Startup succeeded during a held init hook');
		}, error => error);
		const match = failure.message.match(new RegExp(
			`prod-server\\.js \\(pid (\\d+), port ${port}.*initializing the built server: did not start within 10000ms`
		));
		expect(match, failure.message).not.toBeNull();
		const pid = Number(match[1]);
		await expect.poll(() => {
			try { process.kill(pid, 0); }
			catch (error) { return error.code; }
			return 'running';
		}, { timeout: 10000 }).toBe('ESRCH');
	}, 30000);
});
