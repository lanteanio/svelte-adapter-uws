// The `dispose` hook runs last: after `shutdown`, every `close` hook and the
// requests in flight, on the built server, createTestServer and vite dev.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import { buildFixtureOnce } from './helpers/fixture-build.js';
import { freePort, hasUWS } from './helpers/real-runtime.js';
import { serverSurfaces } from './helpers/server-surfaces.js';

async function connect(url) {
	const ws = new WebSocket(url, { origin: url.replace('ws:', 'http:').replace(/\/ws$/, '') });
	await once(ws, 'open');
	return ws;
}

describe('dispose hook', () => {
	const cleanups = [];
	afterEach(async () => {
		for (const cleanup of cleanups.splice(0)) await cleanup();
		vi.restoreAllMocks();
		vi.unstubAllEnvs();
	});

	describe.runIf(hasUWS)('built server', () => {
		// Runs in the child before the server: records the order and stops it.
		const preload = 'data:text/javascript,' + encodeURIComponent(`
			const at = performance.now();
			const note = (text) => process.stdout.write('@' + text + ' ' + Math.round(performance.now() - at) + '\\n');
			globalThis.__stopHooks = {
				upgrade: () => ({}),
				shutdown: (ctx) => note('shutdown deferDispose=' + ctx.deferDispose),
				close() {
					note('close');
					if (process.env.CLOSE === 'hangs') return new Promise(() => {});
					if (process.env.CLOSE === 'waits') return new Promise((done) => setTimeout(done, 1000)).then(() => note('close done'));
				},
				dispose(ctx) {
					note('dispose platform=' + (typeof ctx.platform.publish) + ' reason=' + ctx.reason + ' deadline=' + (typeof ctx.deadline));
					if (process.env.DISPOSE === 'throws') throw new Error('bus is gone');
					if (process.env.DISPOSE === 'hangs') return new Promise(() => {});
				}
			};
			process.on('sveltekit:shutdown', () => note('listener'));
			process.stdin.once('data', () => process.emit('SIGTERM'));
		`);

		async function stopWhileBusy(env = {}) {
			expect(buildFixtureOnce('default')).toBe(true);
			const port = await freePort();
			const child = spawn(process.execPath, ['--import', preload, fileURLToPath(new URL('./fixture/build/index.js', import.meta.url))], {
				env: { ...process.env, HOST: '127.0.0.1', PORT: String(port), ORIGIN: `http://127.0.0.1:${port}`, ...env }
			});
			const exited = once(child, 'exit');
			cleanups.push(async () => { child.kill('SIGKILL'); await exited; });
			let output = '';
			for (const stream of [child.stdout, child.stderr]) stream.on('data', (chunk) => { output += chunk; });
			await expect.poll(() => output, { timeout: 20000 }).toContain('Ready for traffic');
			const ws = await connect(`ws://127.0.0.1:${port}/ws`);
			const closed = once(ws, 'close');
			const held = fetch(`http://127.0.0.1:${port}/slow-hold?ms=700`).then((res) => res.status);
			await expect.poll(async () => (await fetch(`http://127.0.0.1:${port}/healthz`)).status).toBe(200);
			child.stdin.write('stop');
			const [code] = await exited;
			const notes = [...output.matchAll(/^@(.+) (\d+)$/gm)].map((match) => ({ text: match[1], at: Number(match[2]) }));
			return { code, status: await held, close: (await closed)[0], notes, order: notes.map((note) => note.text), output };
		}

		it('runs after the close hooks and the last request, before the process listeners', async () => {
			const { code, status, close, notes, order } = await stopWhileBusy();
			expect(order).toEqual([
				'shutdown deferDispose=true', 'close',
				'dispose platform=function reason=SIGTERM deadline=number', 'listener'
			]);
			expect([code, status, close]).toEqual([0, 200, 1001]);
			// The request was held for 700 ms, and the hook waited for it.
			expect(notes[2].at - notes[1].at).toBeGreaterThan(300);
		}, 60000);

		it.each([
			['throws', {}, 'hook threw or rejected'],
			['hangs', { SHUTDOWN_TIMEOUT: '2' }, 'in `dispose` and the shutdown budget is spent']
		])('goes on with the exit when it %s', async (DISPOSE, env, line) => {
			const { code, order, output } = await stopWhileBusy({ DISPOSE, ...env });
			expect(output).toContain(line);
			expect(order.at(-1)).toBe('listener');
			expect(code).toBe(0);
		}, 60000);

		it('waits for a close hook that returns a promise', async () => {
			const { code, order } = await stopWhileBusy({ CLOSE: 'waits' });
			expect(order.slice(1)).toEqual(['close', 'close done', expect.stringMatching(/^dispose/), 'listener']);
			expect(code).toBe(0);
		}, 60000);

		it('starts at the end of the budget when a close hook never settles', async () => {
			const { code, order, output } = await stopWhileBusy({ CLOSE: 'hangs', SHUTDOWN_TIMEOUT: '2' });
			expect(output).toContain('in a `close` hook and the shutdown budget is spent');
			expect(output).not.toContain('in `dispose` and the shutdown budget');
			expect(order.slice(1)).toEqual(['close', expect.stringMatching(/^dispose/), 'listener']);
			expect(code).toBe(0);
		}, 60000);
	});

	describe.each(serverSurfaces.filter(([name]) => name !== 'built production'))('%s', (_name, boot) => {
		it('runs after the close hooks', async () => {
			const order = [];
			const server = await boot({
				shutdown: (ctx) => { order.push(['shutdown', ctx.deferDispose]); },
				close: () => { order.push(['close']); },
				async dispose({ platform }) { order.push(['dispose', typeof platform.publish]); }
			});
			const ws = await connect(server.wsUrl);
			await Promise.all([once(ws, 'close'), server.stop()]);
			expect(order.at(-1)).toEqual(['dispose', 'function']);
			expect(order).toHaveLength(3);
			expect(order).toContainEqual(['shutdown', true]);
		}, 60000);

		it('waits for a close hook that uses the bus after an await', async () => {
			let bus = true;
			const seen = [];
			const server = await boot({
				async close() { await new Promise((done) => setTimeout(done, 200)); seen.push(bus); },
				async dispose() { bus = false; }
			});
			const sockets = await Promise.all([connect(server.wsUrl), connect(server.wsUrl)]);
			await Promise.all([...sockets.map((ws) => once(ws, 'close')), server.stop()]);
			expect([seen, bus]).toEqual([[true, true], false]);
		}, 60000);

		it('says nothing about it to an app without the hook', async () => {
			let context;
			const server = await boot({ shutdown: (ctx) => { context = ctx; } });
			await server.stop();
			expect('deferDispose' in context).toBe(false);
		}, 60000);

		it('runs although shutdown failed, and contains its own failure', async () => {
			const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
			let ran = false;
			const server = await boot({
				shutdown() { throw new Error('first'); },
				async dispose() { ran = true; throw new Error('second'); }
			});
			await server.stop();
			expect(ran).toBe(true);
			expect(logged.mock.calls.filter((call) => call.join(' ').includes('hook threw or rejected'))).toHaveLength(2);
		}, 60000);
	});

	it.runIf(hasUWS)('is not held up beyond the budget by a close hook that never settles (createTestServer)', async () => {
		vi.stubEnv('SHUTDOWN_TIMEOUT', '1');
		const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
		const { createTestServer } = await import('../src/testing.js');
		let ran = false;
		const server = await createTestServer({ handler: { close: () => new Promise(() => {}), dispose: () => { ran = true; } } });
		await connect(server.wsUrl);
		await server.close();
		expect(ran).toBe(true);
		expect(logged.mock.calls.map((call) => call.join(' ')).filter((line) => line.includes('has not settled'))).toEqual([expect.stringContaining('in a `close` hook')]);
	});

	it.runIf(hasUWS)('is not reported as unsettled when it is done at once after the budget', async () => {
		vi.stubEnv('SHUTDOWN_TIMEOUT', '1');
		const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
		const { createTestServer } = await import('../src/testing.js');
		let ran = false;
		const server = await createTestServer({ handler: { shutdown: () => new Promise(() => {}), dispose: () => { ran = true; } } });
		await server.close();
		expect(ran).toBe(true);
		expect(logged.mock.calls.map((call) => call.join(' ')).filter((line) => line.includes('has not settled'))).toHaveLength(1);
	});
});
