// A stop signal while the app's `init` hook runs, on the built server: `init`
// gets a moment to finish, but it cannot keep the process alive. Windows delivers
// no signal to a child, so there the child emits the event on itself.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { buildFixtureOnce } from './helpers/fixture-build.js';
import { EVAL_TIME_ENV, freePort, hasUWS } from './helpers/real-runtime.js';

const entry = fileURLToPath(new URL('./fixture/build/index.js', import.meta.url));
// Runs in every thread before the server. Written straight to the descriptor,
// because the last console lines of a worker can be lost when the process ends.
const preload = 'data:text/javascript,' + encodeURIComponent(`
	import { mkdirSync, rmdirSync, writeSync } from 'node:fs';
	import { isMainThread } from 'node:worker_threads';
	const note = (text) => writeSync(1, '@' + text + '\\n');
	const after = (ms) => new Promise((done) => setTimeout(done, ms));
	globalThis.__stopHooks = {
		async init() {
			process.on('sveltekit:shutdown', () => note('listener'));
			note('init');
			const mode = process.env.INIT;
			if (mode === 'throws') throw new Error('no database');
			if (mode === 'rejects') await after(1000).then(() => { throw new DOMException('stopped', 'AbortError'); });
			if (mode === 'rejects late') await after(2700).then(() => { throw new Error('too late'); });
			if (mode === 'hangs') await new Promise(() => {});
			// The example in docs/environment.md, with a directory as the lock.
			if (mode === 'migrates') {
				for (;;) {
					try { mkdirSync(process.env.LOCK); break; } catch { await after(20); }
				}
				note('locked');
				const work = (async () => {
					for (let step = 0; step < 14; step++) { await after(500); note('step'); }
				})();
				process.on('sveltekit:shutdown', async () => {
					await work.catch(() => {});
					note('released');
					rmdirSync(process.env.LOCK);
				});
				await work;
			}
			if (mode === 'given up') await new Promise((done) => {
				const log = console.log;
				console.log = (...args) => { log(...args); if (String(args[0]).includes('init has not finished')) done(); };
			});
			if (Number(mode)) await after(Number(mode));
			note('init done');
		},
		shutdown: () => note('shutdown'),
		dispose: () => note('dispose'),
		upgrade: () => ({})
	};
	if (isMainThread) process.stdin.on('data', (name) => process.emit(String(name))).unref();
`);

describe.runIf(hasUWS)('a stop signal while init runs', () => {
	const children = [];
	beforeAll(() => { expect(buildFixtureOnce('default')).toBe(true); }, 400000);
	afterEach(async () => {
		for (const { child, exited } of children.splice(0)) {
			child.kill('SIGKILL');
			await exited;
		}
	});

	/** Starts the server and comes back once `init` runs in every thread. */
	async function startIniting(settings, threads = 1) {
		const port = await freePort();
		const env = { ...process.env };
		for (const key of EVAL_TIME_ENV) delete env[key];
		const child = spawn(process.execPath, ['--import', preload, entry], {
			env: { ...env, HOST: '127.0.0.1', PORT: String(port), ORIGIN: `http://127.0.0.1:${port}`, ...settings }
		});
		const server = { child, port, output: '', exited: once(child, 'exit') };
		children.push(server);
		for (const stream of [child.stdout, child.stderr]) stream.on('data', (chunk) => { server.output += chunk; });
		await expect.poll(() => notes(server).filter((note) => note === 'init').length, { timeout: 20000 }).toBe(threads);
		return server;
	}

	const notes = (server) => [...server.output.matchAll(/^@(.+)$/gm)].map((match) => match[1]);

	async function stop(server, signal = 'SIGTERM') {
		const began = performance.now();
		if (process.platform === 'win32') server.child.stdin.write(signal);
		else server.child.kill(signal);
		const [code, killedBy] = await server.exited;
		return { code, killedBy, ms: performance.now() - began, notes: notes(server).slice() };
	}

	const cluster = { CLUSTER_WORKERS: '2', CLUSTER_MODE: 'acceptor' };
	const topologies = [
		['one process, SIGTERM', {}, 1, 'SIGTERM'],
		['one process, SIGINT', {}, 1, 'SIGINT'],
		['two acceptor workers', cluster, 2, 'SIGTERM'],
		...(process.platform === 'linux' ? [['two reuseport workers', { ...cluster, CLUSTER_MODE: 'reuseport' }, 2, 'SIGINT']] : [])
	];

	it.each(topologies)('ends within seconds although init never settles: %s', async (_name, env, threads, signal) => {
		const server = await startIniting({ INIT: 'hangs', ...env }, threads);
		const stopped = await stop(server, signal);
		expect(stopped, server.output).toMatchObject({ code: 0, killedBy: null });
		// Five seconds for init. A worker used to last until SHUTDOWN_TIMEOUT, 30 seconds.
		expect(stopped.ms).toBeGreaterThan(4500);
		expect(stopped.ms).toBeLessThan(15000);
		// Nothing was finished that the two hooks could undo. What init registered itself runs.
		expect(stopped.notes.sort()).toEqual([...Array(threads).fill('init'), ...Array(threads).fill('listener')]);
		expect(server.output).not.toContain('Ready for traffic');
	}, 60000);

	it.each(topologies)('lets an init finish that needs a moment, and does not start serving: %s', async (_name, env, threads, signal) => {
		const server = await startIniting({ INIT: '1000', ...env }, threads);
		const stopped = await stop(server, signal);
		expect(stopped, server.output).toMatchObject({ code: 0, killedBy: null });
		expect(stopped.ms).toBeLessThan(4500);
		for (const note of ['init done', 'shutdown', 'dispose', 'listener']) {
			expect(stopped.notes.filter((seen) => seen === note), note).toHaveLength(threads);
		}
		if (threads === 1) expect(stopped.notes).toEqual(['init', 'init done', 'shutdown', 'dispose', 'listener']);
		expect(server.output).not.toMatch(/Ready for traffic|Warmed|Worker thread \d+ (registered|listening)|Acceptor listening/);
	}, 60000);

	it('does not serve either when init finishes during the load balancer delay', async () => {
		const server = await startIniting({ INIT: '500', SHUTDOWN_DELAY_MS: '2000', ...cluster }, 2);
		const stopped = await stop(server);
		expect(stopped, server.output).toMatchObject({ code: 0, killedBy: null });
		expect(stopped.notes.filter((note) => note === 'shutdown')).toHaveLength(2);
		expect(server.output).not.toMatch(/Worker thread \d+ registered|Acceptor listening/);
	}, 60000);

	it.each([['one process', {}, 1], ['two workers', cluster, 2]])('stops cleanly when init rejects after the signal: %s', async (_name, env, threads) => {
		const server = await startIniting({ INIT: 'rejects', ...env }, threads);
		const stopped = await stop(server);
		expect(stopped, server.output).toMatchObject({ code: 0, killedBy: null });
		expect(stopped.ms).toBeLessThan(4500);
		expect(stopped.notes.sort()).toEqual([...Array(threads).fill('init'), ...Array(threads).fill('listener')]);
		// The operator learns why, although the exit code is 0.
		expect(server.output.match(/"message":"stopped"/g), server.output).toHaveLength(threads);
		expect(server.output).toContain('ADAPTER-ERR-WS-INIT-HOOK-THREW');
	}, 60000);

	it('still ends with status 1 when init throws and nobody asked for a stop', async () => {
		const server = await startIniting({ INIT: 'throws' });
		expect((await server.exited)[0]).toBe(1);
		expect(server.output).toContain('no database');
		expect(server.output).not.toContain('ADAPTER-ERR-WS-INIT-HOOK-THREW');
	}, 30000);

	it('reports the error of an init that throws after it was given up', async () => {
		const server = await startIniting({ INIT: 'rejects late', SHUTDOWN_TIMEOUT: '4' });
		const held = fetch(`http://127.0.0.1:${server.port}/slow-hold?ms=3500`).then((res) => res.status);
		await expect.poll(() => server.output, { timeout: 10000 }).toContain('[slow-hold] holding');
		const stopped = await stop(server);
		expect(await held, server.output).toBe(200);
		expect(stopped.code).toBe(0);
		expect(server.output).toContain('init has not finished');
		expect(server.output).toContain('"message":"too late"');
	}, 30000);

	it('gives a migration that a listener waits for more than the five seconds, and one worker at a time the lock', async () => {
		const folder = mkdtempSync(join(tmpdir(), 'stop-init-'));
		try {
			const server = await startIniting({ INIT: 'migrates', LOCK: join(folder, 'lock'), ...cluster }, 2);
			await expect.poll(() => notes(server), { timeout: 10000 }).toContain('locked');
			const stopped = await stop(server);
			expect(stopped, server.output).toMatchObject({ code: 0, killedBy: null });
			expect(stopped.ms).toBeGreaterThan(5500);
			expect(stopped.notes.filter((note) => ['locked', 'step', 'released'].includes(note)))
				.toEqual(['locked', ...Array(14).fill('step'), 'released']);
		} finally {
			rmSync(folder, { recursive: true, force: true });
		}
	}, 60000);

	it('answers an open request and leaves it half of a short budget', async () => {
		const server = await startIniting({ INIT: 'hangs', SHUTDOWN_TIMEOUT: '4' });
		const held = fetch(`http://127.0.0.1:${server.port}/slow-hold?ms=3000`).then((res) => res.status);
		await expect.poll(() => server.output, { timeout: 10000 }).toContain('[slow-hold] holding');
		const stopped = await stop(server);
		expect(await held, server.output).toBe(200);
		expect(stopped.code).toBe(0);
		expect(stopped.ms).toBeLessThan(3900);
		expect(server.output).toContain('Shutdown complete');
	}, 30000);

	it('does not run dispose when init finishes after the shutdown hook was left out', async () => {
		const server = await startIniting({ INIT: 'given up', SHUTDOWN_TIMEOUT: '4' });
		const held = fetch(`http://127.0.0.1:${server.port}/slow-hold?ms=3000`).then((res) => res.status);
		await expect.poll(() => server.output, { timeout: 10000 }).toContain('[slow-hold] holding');
		const stopped = await stop(server);
		expect(await held, server.output).toBe(200);
		expect(stopped.code).toBe(0);
		expect(stopped.notes).toEqual(['init', 'init done', 'listener']);
	}, 30000);

	it('waits for init without a limit when SHUTDOWN_TIMEOUT is 0', async () => {
		const server = await startIniting({ INIT: '7000', SHUTDOWN_TIMEOUT: '0' });
		const stopped = await stop(server);
		expect(stopped, server.output).toMatchObject({ code: 0, killedBy: null });
		expect(stopped.notes).toEqual(['init', 'init done', 'shutdown', 'dispose', 'listener']);
	}, 30000);
});
