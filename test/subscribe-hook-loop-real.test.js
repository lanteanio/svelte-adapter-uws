// A subscribe hook that asks the platform about the topic it is deciding runs
// itself. On every server surface the runs of one connection end at the budget
// for pending checks, and the server says once which hook does it.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MAX_PENDING_SUBSCRIBES_PER_CONNECTION as LIMIT } from '../src/runtime/utils/caps.js';
import { beginSubscribeCheck, endSubscribeCheck } from '../src/runtime/utils/ws-symbols.js';
import { hasUWS, connectRealClient, startRealRuntime } from './helpers/real-runtime.js';
import { bootViteDev } from './helpers/vite-dev.js';

const NOTICED = Symbol.for('adapter-uws.subscribe-loop-noticed');

function handler() {
	let runs = 0;
	return {
		async subscribe(ws, topic, { platform }) {
			runs++;
			if (topic === 'loop:check') return await platform.checkSubscribe(ws, topic);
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
			expect(notices()[0]).toContain('A connection has ' + LIMIT + ' subscribe checks');
			expect(await subscribe('loop:subscribe')).toEqual([LIMIT, 'subscribed']);
			expect(notices()).toHaveLength(1);
			// Every run was counted out again.
			expect(await subscribe('loop:check')).toEqual([LIMIT + 1, 'RATE_LIMITED']);
			expect(await subscribe('plain:2')).toEqual([1, 'subscribed']);
		}, 60000);

		it('names it for platform.subscribe too', async () => {
			expect(await subscribe('loop:subscribe')).toEqual([LIMIT, 'subscribed']);
			expect(notices()).toHaveLength(1);
		}, 60000);
	});
}

describe('the count of checks in flight', () => {
	const fill = (ws) => Array.from({ length: LIMIT }, () => beginSubscribeCheck(ws));

	it('is kept for each connection and freed by every answer', () => {
		const userData = {};
		const ws = { getUserData: () => userData }, other = { getUserData: () => ({}) };
		const counted = fill(ws);
		expect(counted.includes(null)).toBe(false);
		expect(beginSubscribeCheck(ws)).toBeNull();
		expect(beginSubscribeCheck(other)).not.toBeNull();
		endSubscribeCheck(counted[0]);
		expect(beginSubscribeCheck(ws)).not.toBeNull();
		expect(beginSubscribeCheck(ws)).toBeNull();
	});

	it('ends a loop on a socket that closed meanwhile', () => {
		const closed = { getUserData() { throw new Error('closed'); } };
		const counted = fill(closed);
		expect(beginSubscribeCheck(closed)).toBeNull();
		counted.forEach(endSubscribeCheck);
		endSubscribeCheck(beginSubscribeCheck(closed));
	});
});
