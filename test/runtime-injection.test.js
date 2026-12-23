import { once } from 'node:events';
import { expect, it, onTestFinished, vi } from 'vitest';
import { createScheduler, createSeededRng } from '../src/runtime/sim-core.js';
import { createChaosState, createTestServer } from '../src/testing.js';
import { setRuntimeEnv, resetRuntimeEnv } from '../src/runtime/runtime.js';
import { WS_CAPS, WS_LEASE } from '../src/runtime/utils/ws-symbols.js';
import { createLeaseState } from '../src/runtime/wire.js';
import * as client from '../src/client-runtime.js';
import { buildFixtureOnce } from './helpers/fixture-build.js';
import { variantOut } from './fixture/variants.js';
import { connectRealClient, hasUWS } from './helpers/real-runtime.js';

it('uses the active runtime for chaos while preserving a caller-supplied RNG', () => {
	const defaults = createChaosState();
	const explicit = createChaosState({ random: () => 0.75 });
	setRuntimeEnv({ rng: { float: () => 0.25 } });
	onTestFinished(resetRuntimeEnv);
	for (const state of [defaults, explicit]) state.set({ scenario: 'drop-outbound', dropRate: 0.5 });
	expect(defaults.shouldDropOutbound()).toBe(true);
	expect(explicit.shouldDropOutbound()).toBe(false);
	for (const state of [defaults, explicit]) state.set({ scenario: 'ipc-reorder', maxJitterMs: 100 });
	expect(defaults.getDelayMs()).toBe(25);
	expect(explicit.getDelayMs()).toBe(75);
});

it('expires a negotiated lease on the injected monotonic clock', async () => {
	const scheduler = createScheduler();
	const server = await createTestServer({ handler: {} });
	onTestFinished(() => server.close());
	const conn = await connectRealClient(server.wsUrl);
	onTestFinished(() => conn.close());
	setRuntimeEnv({ clock: { monotonic: scheduler.now } });
	onTestFinished(resetRuntimeEnv);
	const user = server.wsConnections.values().next().value.getUserData();
	expect(user[WS_LEASE]).toBeUndefined();
	conn.send({ type: 'hello', caps: ['lease'] });
	const { parsed: first } = await conn.waitFor(f => f?.type === 'lease', 3000);
	expect(first).toEqual({ type: 'lease', count: 256, ttlMs: 10000 });
	const slot = user[WS_LEASE];
	expect(slot).toMatchObject({ granted: 256, saturation: 0 });
	const client = createLeaseState({ requestCount: first.count, ttlMs: first.ttlMs, now: scheduler.now });
	client.grant();
	const deadline = client.expiresAt();
	expect(deadline).toBe(scheduler.now() + 10000);
	await scheduler.advanceTo(deadline - 1);
	expect(client.tryAcquire()).toBe(true);
	const repeated = once(conn.ws, 'message');
	conn.send({ type: 'hello', caps: ['lease', 'hello.ok:1'] });
	const ack = JSON.parse((await repeated)[0]);
	expect(ack.type).toBe('hello-ok');
	expect(ack).not.toHaveProperty('lease');
	expect(user[WS_LEASE]).toBe(slot);
	await scheduler.advanceTo(deadline);
	expect(client.tryAcquire()).toBe(false);
	expect(client.enqueue('delayed')).toBe(true);
	const reply = once(conn.ws, 'message');
	conn.send({ type: 'request-n', n: 1, queued: 1 });
	const next = JSON.parse((await reply)[0]);
	expect(next).toEqual({ type: 'lease', count: 256, ttlMs: 10000 });
	expect(client.requestN(next.count, next.ttlMs)).toEqual(['delayed']);
	expect(user[WS_LEASE]).toBe(slot);
	expect(slot).toMatchObject({ granted: 256, saturation: 1 / 256 });
});

it.each([
	['built-in', ['batch', 'hello.ok:1']],
	['mixed', ['batch', 'hello.ok:1', 'custom:1']]
])('keeps %s capabilities isolated across peers and repeated hello frames', async (_, caps) => {
	const server = await createTestServer({ handler: {} });
	onTestFinished(() => server.close());
	const hello = { type: 'hello', caps };
	const peers = [];
	for (let i = 0; i < 2; i++) {
		const peer = await connectRealClient(server.wsUrl);
		onTestFinished(() => peer.close());
		peer.send(hello);
		expect(await peer.waitFor(f => f?.type === 'hello-ok', 3000)).not.toBeNull();
		peers.push(peer);
	}
	const [a, b] = [...server.wsConnections].map(ws => ws.getUserData());
	const initial = a[WS_CAPS];
	Set.prototype.delete.call(initial, 'batch');
	initial.add('changed');
	expect([...b[WS_CAPS]]).toEqual(hello.caps);
	initial.delete('changed');
	initial.add('batch');
	const reply = once(peers[0].ws, 'message');
	peers[0].send({ type: 'hello', caps: ['hello.ok:1'] });
	expect(JSON.parse((await reply)[0]).type).toBe('hello-ok');
	expect([...a[WS_CAPS]]).toEqual(['hello.ok:1']);
	expect([...b[WS_CAPS]]).toEqual(hello.caps);
});

it('retained client helpers follow each override and return to native timers', async () => {
	const { now, randomFloat, setTimer, clearTimer } = client;
	const native = client.getRuntimeEnv();
	const calls = [];
	onTestFinished(client.resetRuntimeEnv);
	const active = client.setRuntimeEnv({
		clock: { now() { return this.wallEpoch() + 1; }, wallEpoch: () => 40 },
		rng: { float: () => 0.125 },
		timers: {
			set(fn, ms, arg) { calls.push(ms); fn(arg); return 42; },
			clear(handle) { calls.push(handle); }
		}
	});
	expect(client.getRuntimeEnv()).toBe(active);
	expect(now()).toBe(41);
	expect(randomFloat()).toBe(0.125);
	clearTimer(setTimer(value => calls.push(value), 5, 'tick'));
	expect(calls).toEqual([5, 'tick', 42]);
	client.setRuntimeEnv({ clock: { now: () => 81 } });
	expect(now()).toBe(81);
	expect(client.getRuntimeEnv().rng.float).toBe(native.rng.float);
	await expect(new Promise(resolve => setTimer(resolve, 0, 'native'))).resolves.toBe('native');
	client.setRuntimeEnv(active);
	client.resetRuntimeEnv();
	expect(client.getRuntimeEnv()).toBe(native);
	clearTimer(setTimer(() => {}, 5));
	expect(calls).toEqual([5, 'tick', 42]);
	const before = Date.now();
	const wall = now();
	expect(wall).toBeGreaterThanOrEqual(before);
	expect(wall).toBeLessThanOrEqual(Date.now());
});

it('schedules and cancels virtual frames even when the browser provides native frames', async () => {
	const scheduler = createScheduler();
	const start = scheduler.now();
	const frames = [];
	const browser = new Map();
	vi.stubGlobal('requestAnimationFrame', cb => { browser.set(7, cb); return 7; });
	vi.stubGlobal('cancelAnimationFrame', id => browser.delete(id));
	onTestFinished(() => { client.resetRuntimeEnv(); vi.unstubAllGlobals(); });
	const native = client.scheduleFrame(() => frames.push('native'));
	expect(browser.size).toBe(1);
	client.cancelFrame(native);
	expect(browser.size).toBe(0);
	client.setRuntimeEnv(scheduler.buildEnv(createSeededRng(1)));
	const dropped = client.scheduleFrame(() => frames.push('cancelled'));
	client.scheduleFrame(() => frames.push('virtual'));
	expect(browser.size).toBe(0);
	client.resetRuntimeEnv();
	client.cancelFrame(dropped);
	await scheduler.advanceTo(start + 15);
	expect(frames).toEqual([]);
	await scheduler.advanceTo(start + 16);
	expect(frames).toEqual(['virtual']);
});

it.runIf(hasUWS)('aborts only overdue warmup renders and releases completed deadlines', async () => {
	expect(buildFixtureOnce('default')).toBe(true);
	const load = (file) => import(new URL('./fixture/' + variantOut('default') + '/' + file, import.meta.url).href);
	const { server } = await load('_init.js');
	const { warmSSR } = await load('handler/warmup.js');
	const runtime = await load('runtime.js');
	const signals = {};
	const respond = vi.spyOn(server, 'respond').mockImplementation(async (request) => {
		const path = new URL(request.url).pathname;
		signals[path] = request.signal;
		if (path === '/error') throw new Error('render failed');
		if (path === '/slow') await new Promise((_, reject) => request.signal.addEventListener('abort', () => reject(request.signal.reason)));
		return new Response('ok');
	});
	vi.spyOn(console, 'warn').mockImplementation(() => {});
	const scheduler = createScheduler();
	runtime.setRuntimeEnv(scheduler.buildEnv(createSeededRng(2)), { force: true });
	onTestFinished(() => { runtime.resetRuntimeEnv(); vi.restoreAllMocks(); });
	const pending = warmSSR(['/ok', '/error', '/slow'], {});
	await scheduler.advanceTo(scheduler.now() + 4999);
	expect(respond).toHaveBeenCalledTimes(3);
	expect(signals['/slow'].aborted).toBe(false);
	expect(scheduler.pending()).toBe(0);
	await scheduler.advanceTo(scheduler.now() + 1);
	expect(signals['/slow'].reason?.name).toBe('TimeoutError');
	expect(signals['/ok'].aborted).toBe(false);
	expect(signals['/error'].aborted).toBe(false);
	expect(await pending).toBe(1);
}, 400_000);
