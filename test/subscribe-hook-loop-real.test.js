// A subscribe hook that asks the platform about the topic it is deciding runs
// itself. On every server surface the runs of one connection end at a limit,
// also when the hook asks twice or does not wait for the answer, and the server says once
// which hook does it.

import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MAX_PENDING_SUBSCRIBES_PER_CONNECTION as LIMIT } from '../src/runtime/utils/caps.js';
import { beginSubscribeCheck, endSubscribeCheck } from '../src/runtime/utils/ws-symbols.js';
import { hasUWS, connectRealClient, startRealRuntime } from './helpers/real-runtime.js';
import { bootViteDev } from './helpers/vite-dev.js';
import { serverSurfaces } from './helpers/server-surfaces.js';
import { buildFixtureOnce } from './helpers/fixture-build.js';

const NOTICED = Symbol.for('adapter-uws.subscribe-loop-noticed');

function handler() {
	let runs = 0;
	return {
		async subscribe(ws, topic, { platform }) {
			// A loop without an end would never let the test time out.
			if (++runs > 10 * LIMIT) return new Promise(() => {});
			if (topic === 'loose:check') { await null; platform.checkSubscribe(ws, topic); return; }
			if (topic === 'loop:check') return await platform.checkSubscribe(ws, topic);
			if (topic.startsWith('twice:')) {
				const ask = topic === 'twice:check' ? 'checkSubscribe' : 'subscribe';
				const first = await platform[ask](ws, topic), second = await platform[ask](ws, topic);
				return first ?? second ?? undefined;
			}
			if (topic.startsWith('parent')) return await platform.checkSubscribe(ws, topic.split('/')[0]);
			if (topic === 'loop:subscribe') await platform.subscribe(ws, topic);
			if (topic === 'other') await platform.subscribe(ws, 'other:meta');
		},
		message(ws, { platform }) {
			platform.send(ws, 'probe', 'runs', runs);
			runs = 0;
		}
	};
}

const surfaces = {
	testing: async () => {
		const { createTestServer } = await import('../src/testing.js');
		const server = await createTestServer({ handler: handler() });
		return { url: server.wsUrl, stop: () => server.close() };
	},
	vite: async () => {
		const dev = await bootViteDev({ handler: handler() });
		return { url: 'ws://127.0.0.1:' + dev.port + '/ws', headers: { origin: 'http://127.0.0.1:' + dev.port }, stop: () => dev.close() };
	},
	built: async () => {
		const server = await startRealRuntime({ variant: 'parkmany' });
		return { url: server.wsUrl, stop: () => server.stop() };
	}
};

for (const [name, start] of Object.entries(surfaces)) {
	describe.skipIf(name !== 'vite' && !hasUWS)('a subscribe hook that asks about its own topic on ' + name, () => {
		let server, client, warn;
		beforeEach(async () => {
			delete globalThis[NOTICED];
			server = await start();
			client = await connectRealClient(server.url, { headers: server.headers });
			warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		}, 240000);
		afterEach(async () => {
			warn?.mockRestore();
			client?.close();
			await server?.stop();
			delete globalThis[NOTICED];
		});
		let ref = 0;
		async function subscribe(topic) {
			client.send({ type: 'subscribe', topic, ref: ++ref });
			const mine = ref;
			const { parsed } = await client.waitFor((frame) => frame?.ref === mine, 20000);
			client.frames.length = 0;
			client.send({ type: 'runs' });
			const { data } = (await client.waitFor((frame) => frame?.event === 'runs', 5000)).parsed;
			return [data, parsed.reason ?? parsed.type];
		}
		const notices = () => warn.mock.calls.map((args) => args.join(' ')).filter((line) => line.includes('runtime.subscription.hook-loop'));

		it('ends the loop, names the hook once and serves the next topic', async () => {
			expect(await subscribe('plain')).toEqual([1, 'subscribed']);
			expect(await subscribe('other')).toEqual([2, 'subscribed']);
			expect(notices()).toEqual([]);
			// The hook of the frame runs first, then once for each counted check.
			expect(await subscribe('loop:check')).toEqual([LIMIT + 1, 'RATE_LIMITED']);
			expect(notices()).toHaveLength(1);
			expect(notices()[0]).toMatch(/subscribe or subscribeBatch hook that calls platform\.subscribe or platform\.checkSubscribe/);
			expect(notices()[0]).toContain('A connection has ' + LIMIT + ' subscribe checks waiting for their hook, or started ' + 4 * LIMIT + ' ');
			expect(await subscribe('loop:subscribe')).toEqual([LIMIT, 'subscribed']);
			expect(notices()).toHaveLength(1);
			// Every run was counted out again.
			expect(await subscribe('loop:check')).toEqual([LIMIT + 1, 'RATE_LIMITED']);
			expect(await subscribe('plain:2')).toEqual([1, 'subscribed']);
		}, 60000);

		it.each(['twice:check', 'twice:subscribe'])('ends the loop of a hook that asks %s', async (topic) => {
			const [runs, answer] = await subscribe(topic);
			expect(answer).toBe('RATE_LIMITED');
			expect(runs).toBeGreaterThan(LIMIT);
			expect(runs).toBeLessThanOrEqual(2 * LIMIT + 1);
			expect(await subscribe('plain')).toEqual([1, 'subscribed']);
		}, 60000);

		it('ends the loop of a hook that does not wait for its check', async () => {
			const [runs, answer] = await subscribe('loose:check');
			expect([runs, answer]).toEqual([4 * LIMIT + 1, 'subscribed']);
			expect(notices()).toHaveLength(1);
			expect(await subscribe('loose:check:2')).toEqual([1, 'subscribed']);
			expect(await subscribe('plain')).toEqual([1, 'subscribed']);
		}, 60000);

		// The parent of a name without a slash is the name itself.
		it.each(['parent', 'parent/child'])('ends the loop of a hook that asks for the parent of %s', async (topic) => {
			expect(await subscribe(topic)).toEqual([LIMIT + 1, 'RATE_LIMITED']);
			expect(await subscribe('plain')).toEqual([1, 'subscribed']);
		}, 60000);

		it('names it for platform.subscribe too', async () => {
			expect(await subscribe('loop:subscribe')).toEqual([LIMIT, 'subscribed']);
			expect(notices()).toHaveLength(1);
		}, 60000);
	});
}

// The run inside itself ended the process or not, depending on where the stack was
// full. So each server has a process of its own, with a small stack.
describe('a subscribeBatch hook that asks about its own topic at once and does not wait', () => {
	it.each(serverSurfaces.map(([name]) => [name]))('gets a turn for each run on %s', (name) => {
		if (name === 'built production') expect(buildFixtureOnce('parkmany')).toBe(true);
		const child = spawnSync(process.execPath, ['--stack-size=500', fileURLToPath(new URL('./helpers/subscribe-batch-stack-child.mjs', import.meta.url)), name], { encoding: 'utf8', timeout: 100000, windowsHide: true });
		const output = child.stdout + child.stderr;
		expect(child.status, output).toBe(0);
		const depths = [0, 3, 10, 30, 100];
		expect(JSON.parse(/ROWS (.*)/.exec(output)[1])).toEqual(Object.fromEntries([
			...depths.map((depth) => ['now:subscribe:' + depth, [expect.any(Number), 'subscribed']]),
			...depths.map((depth) => ['now:checkSubscribe:' + depth, [4 * LIMIT + 1, 'subscribed']])
		]));
	}, 400000);
});

describe('the count of checks in flight', () => {
	const fill = (ws) => Array.from({ length: LIMIT }, () => beginSubscribeCheck(ws));

	const connection = () => { const userData = {}; return { getUserData: () => userData }; };

	it('is kept for each connection and refuses at the limit until all have answered', () => {
		const ws = connection(), other = connection();
		const counted = fill(ws);
		expect(counted.includes(null)).toBe(false);
		endSubscribeCheck(counted.pop());
		counted.push(beginSubscribeCheck(ws));
		expect(beginSubscribeCheck(ws)).toBeNull();
		expect(beginSubscribeCheck(other)).not.toBeNull();
		while (counted.length > 0) {
			expect(beginSubscribeCheck(ws)).toBeNull();
			endSubscribeCheck(counted.pop());
		}
		expect(fill(ws).includes(null)).toBe(false);
	});

	it('refuses while the subscribes in flight are at the limit, and no longer', () => {
		const ws = connection();
		expect(beginSubscribeCheck(ws, LIMIT)).toBeNull();
		const counted = beginSubscribeCheck(ws, LIMIT - 1);
		expect(counted).not.toBeNull();
		expect(beginSubscribeCheck(ws, LIMIT)).toBeNull();
		expect(beginSubscribeCheck(ws)).toBeNull();
		endSubscribeCheck(counted);
		expect(beginSubscribeCheck(ws)).not.toBeNull();
	});

	it('lets checks that overlap start without end while the event loop turns', async () => {
		const ws = connection();
		let held = beginSubscribeCheck(ws);
		for (let i = 0; i < 10 * LIMIT; i++) {
			if (i % LIMIT === 0) await new Promise(setImmediate);
			const next = beginSubscribeCheck(ws);
			expect(next).not.toBeNull();
			endSubscribeCheck(held);
			held = next;
		}
		endSubscribeCheck(held);
	});

	it.each([['closed meanwhile', () => { throw new Error('closed'); }], ['has no user data', () => undefined]])('ends a loop on a socket that %s', (_, getUserData) => {
		const closed = { getUserData };
		const counted = fill(closed);
		expect(beginSubscribeCheck(closed)).toBeNull();
		counted.forEach(endSubscribeCheck);
		endSubscribeCheck(beginSubscribeCheck(closed));
	});
});
