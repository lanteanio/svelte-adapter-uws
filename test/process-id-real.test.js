// platform.processId: one value across the workers of a process, a different
// one in another process, read by real clients through the fixture's whoami
// probe; plus its single-process, createTestServer and dev shapes.

import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { WebSocket } from 'ws';
import { buildFixtureOnce } from './helpers/fixture-build.js';
import { EVAL_TIME_ENV, freePort, hasUWS, startRealRuntime, REAL_BOOT_BUDGET_MS } from './helpers/real-runtime.js';

const describeUWS = hasUWS ? describe : describe.skip;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const fixtureDir = fileURLToPath(new URL('./fixture', import.meta.url));
let teardown = [];

afterEach(async () => {
	for (const fn of teardown.reverse()) {
		try { await fn(); } catch { /* already down */ }
	}
	teardown = [];
});

let nonce = 0;
async function whoami(url) {
	const ws = new WebSocket(url);
	const frames = [];
	ws.on('message', (data) => { try { frames.push(JSON.parse(data.toString())); } catch { /* binary */ } });
	await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
	teardown.push(() => ws.terminate());
	const ask = async () => {
		const wanted = ++nonce;
		ws.send(JSON.stringify({ type: 'whoami', nonce: wanted }));
		const deadline = Date.now() + 5000;
		for (;;) {
			const hit = frames.find((f) => f.event === 'whoami' && f.data?.nonce === wanted);
			if (hit) return hit.data;
			if (Date.now() > deadline) throw new Error('whoami timed out');
			await new Promise((r) => setTimeout(r, 5));
		}
	};
	return { ...(await ask()), ask, send: (message) => ws.send(JSON.stringify(message)) };
}

async function bootCluster() {
	const port = await freePort();
	const env = { ...process.env };
	for (const name of EVAL_TIME_ENV) delete env[name];
	delete env.SSL_CERT;
	delete env.SSL_KEY;
	Object.assign(env, { HOST: '127.0.0.1', PORT: String(port), CLUSTER_WORKERS: '2', CLUSTER_MODE: 'acceptor' });
	const child = spawn(process.execPath, [path.join(fixtureDir, 'build', 'index.js')], { cwd: fixtureDir, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
	teardown.push(async () => {
		if (child.exitCode === null && child.signalCode === null) {
			const exit = once(child, 'exit');
			child.kill('SIGKILL');
			await exit;
		}
	});
	let output = '';
	const ready = await new Promise((resolve) => {
		const scan = (chunk) => {
			output += chunk.toString();
			if (output.includes('Acceptor listening')
				&& new Set([...output.matchAll(/Worker thread (\d+) registered/g)].map((m) => m[1])).size >= 2) resolve(true);
		};
		child.stdout.on('data', scan);
		child.stderr.on('data', scan);
		child.on('exit', () => resolve(false));
		setTimeout(() => resolve(false), 20000);
	});
	expect(ready, output).toBe(true);
	return `ws://127.0.0.1:${port}/ws`;
}

/** Two clients on different worker threads of one cluster. */
async function distinctWorkers(url) {
	const a = await whoami(url);
	for (let i = 0; i < 12; i++) {
		const b = await whoami(url);
		if (b.threadId !== a.threadId) return [a, b];
	}
	throw new Error('could not reach a second worker');
}

describeUWS('platform.processId on a real clustered runtime', () => {
	beforeAll(() => {
		expect(buildFixtureOnce('default')).toBe(true);
	}, 400000);

	it('is one id across the workers of a process and another in the next process', async () => {
		const first = await distinctWorkers(await bootCluster());
		expect(first[0].processId).toMatch(UUID);
		expect(first[1].processId).toBe(first[0].processId);
		expect((await first[0].ask()).processId).toBe(first[0].processId);
		const second = await distinctWorkers(await bootCluster());
		expect(second[1].processId).toBe(second[0].processId);
		expect(second[0].processId).not.toBe(first[0].processId);
	}, 90000);

	it('keeps the id across a worker respawn', async () => {
		const url = await bootCluster();
		const before = await whoami(url);
		const known = new Set([before.threadId]);
		const victim = await whoami(url);
		known.add(victim.threadId);
		// The fixture ends the worker thread this connection landed on; the
		// primary respawns that slot as a new thread.
		victim.send({ type: 'exit-worker' });
		let respawned = null;
		const deadline = Date.now() + 30000;
		while (respawned === null && Date.now() < deadline) {
			await new Promise((r) => setTimeout(r, 200));
			try {
				const probe = await whoami(url);
				if (!known.has(probe.threadId)) respawned = probe;
			} catch { /* the slot is still restarting */ }
		}
		expect(respawned, 'no respawned worker answered').not.toBeNull();
		expect(respawned.processId).toBe(before.processId);
	}, 90000);
});

describeUWS('platform.processId without worker threads', () => {
	it('is a stable UUID on single-process production', async () => {
		const runtime = await startRealRuntime({ variant: 'default' });
		teardown.push(() => runtime.stop());
		const a = await whoami(runtime.wsUrl);
		const b = await whoami(runtime.wsUrl);
		expect(a.processId).toMatch(UUID);
		expect(b.processId).toBe(a.processId);
	}, REAL_BOOT_BUDGET_MS);

	it('gives every worker of the cluster simulator one id, respawns included', async () => {
		const { runSim } = await import('../src/sim.js');
		const run = async () => {
			const ids = [];
			const handler = { open(_ws, ctx) { ids.push(ctx.platform.processId); } };
			await runSim({
				workers: 2, clients: 0, steps: 50, handler, seed: 'process-id',
				scenario: async (api) => {
					api.worker(0).connect();
					api.worker(1).connect();
					await api.advance(20);
					api.flapWorker(1);
					await api.advance(200);
					api.worker(1).connect();
					await api.advance(20);
				}
			});
			return ids;
		};
		const ids = await run();
		expect(ids.length).toBe(3);
		expect(new Set(ids).size).toBe(1);
		expect(ids[0]).toMatch(UUID);
		// Derived from the seed: the same run reports the same id.
		expect(await run()).toEqual(ids);
	});

	it('gives each createTestServer its own stable id', async () => {
		const { createTestServer } = await import('../src/testing.js');
		const one = await createTestServer();
		const two = await createTestServer();
		teardown.push(() => one.close(), () => two.close());
		expect(one.platform.processId).toMatch(UUID);
		expect(one.platform.processId).toBe(one.platform.processId);
		expect(two.platform.processId).not.toBe(one.platform.processId);
	});

	it('is a stable UUID on the dev server', async () => {
		const { default: uws } = await import('../src/vite.js');
		let platform = null;
		const handler = { init(ctx) { platform = ctx.platform; } };
		const httpServer = createServer();
		await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
		teardown.push(() => new Promise((resolve) => httpServer.close(() => resolve(undefined))));
		await uws({ allowedOrigins: '*', handler: '/virtual-ws-handler' }).configureServer({
			httpServer,
			middlewares: { stack: [], use() {} },
			config: { root: process.cwd(), logger: { warn() {}, info() {}, error() {} }, server: {} },
			async ssrLoadModule() { return { default: handler, ...handler }; }
		});
		const ws = new WebSocket('ws://127.0.0.1:' + httpServer.address().port + '/ws');
		teardown.push(() => ws.terminate());
		await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
		await expect.poll(() => platform, { timeout: 3000 }).not.toBeNull();
		expect(platform.processId).toMatch(UUID);
		expect(platform.processId).toBe(platform.processId);
	});
});
