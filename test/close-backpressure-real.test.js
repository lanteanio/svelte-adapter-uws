// Real-socket backpressure-safe close frame delivery tests.
//
// Exercises BOTH the real production built runtime (`closebackpressure`
// variant, maxBackpressure=65536, closeDrainTimeoutMs=400) AND `createTestServer`
// with real paused TCP readers so uWS fills the kernel send buffer past
// `maxBackpressure`. Verifies:
//   1. Resuming a slow reader closed with 4429, 4403 ('session_revoked'), and
//      1013 observes those EXACT close codes (NOT 1006).
//   2. A peer that never drains is forcefully terminated promptly after
//      `closeDrainTimeoutMs` (code 1006 on server close) with zero connection
//      or timer leaks.

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import WebSocket from 'ws';
import { connectRealClient, hasUWS, REAL_BOOT_BUDGET_MS, startRealRuntime } from './helpers/real-runtime.js';
import { serverSurfaces } from './helpers/server-surfaces.js';
import { createTestServer } from '../src/testing.js';
import * as closeBackpressureHooks from './fixture/src/hooks.ws.close-backpressure.js';

const describeUWS = hasUWS ? describe : describe.skip;

function connectWs(url) {
	return new Promise((resolve, reject) => {
		const ws = new WebSocket(url, { perMessageDeflate: false });
		const queue = [];
		const waiters = [];
		let closeInfo = null;
		let closeResolve = null;
		const closed = new Promise((r) => { closeResolve = r; });

		ws.on('message', (data, isBinary) => {
			if (isBinary) return;
			const parsed = JSON.parse(String(data));
			if (waiters.length > 0) {
				const idx = waiters.findIndex((w) => w.pred(parsed));
				if (idx >= 0) {
					const w = waiters.splice(idx, 1)[0];
					clearTimeout(w.timer);
					w.resolve(parsed);
					return;
				}
			}
			queue.push(parsed);
		});
		ws.on('close', (code, reason) => {
			closeInfo = { code, reason: Buffer.from(reason).toString('utf8') };
			closeResolve(closeInfo);
		});
		ws.on('open', () => resolve({
			ws,
			closed,
			getCloseInfo: () => closeInfo,
			waitFor(pred, timeoutMs = 5000) {
				const idx = queue.findIndex(pred);
				if (idx >= 0) return Promise.resolve(queue.splice(idx, 1)[0]);
				return new Promise((res, rej) => {
					const timer = setTimeout(() => {
						const at = waiters.findIndex((w) => w.resolve === res);
						if (at >= 0) waiters.splice(at, 1);
						rej(new Error('timed out waiting for frame'));
					}, timeoutMs);
					waiters.push({ pred, resolve: res, timer });
				});
			}
		}));
		ws.on('error', reject);
	});
}

async function runBackpressureSuite(wsUrl) {
	const observer = await connectWs(wsUrl);
	let nonce = 1;
	const ask = async (payload, expectedEvent, timeoutMs = 5000) => {
		const n = nonce++;
		observer.ws.send(JSON.stringify({ ...payload, nonce: n }));
		return observer.waitFor((m) => m.topic === 'bp-observer' && m.event === expectedEvent && m.data?.nonce === n, timeoutMs);
	};

	try {
		for (const [code, reason] of [
			[4429, 'control frame budget exhausted'],
			[4403, 'session_revoked'],
			[1013, 'try again later']
		]) {
			const id = `slow-${code}-${nonce}`;
			const target = await connectWs(wsUrl);
			const joinNonce = nonce++;
			target.ws.send(JSON.stringify({ type: 'join', id, nonce: joinNonce }));
			await target.waitFor((m) => m.topic === 'bp-observer' && m.event === 'joined' && m.data?.nonce === joinNonce);

			// Use `ws.pause()` (NOT `_socket.pause()` alone): `ws`'s own
			// `receiverOnDrain` resumes `_socket` unless `ws.isPaused` is true.
			target.ws.pause();

			const closing = await ask({ type: 'saturate-and-close', id, code, reason }, 'closing');
			expect(closing.data.bufferedBeforeEnd).toBeGreaterThanOrEqual(65536);
			expect(closing.data.probeSendBeforeEnd).toBe(2);
			expect(closing.data.sendAfterEnd).toBe(2);
			expect(closing.data.subscribeAfterEnd).toBe(false);

			// Confirm the close stays deferred while paused rather than draining immediately.
			await new Promise((r) => setTimeout(r, 50));
			expect(target.getCloseInfo()).toBeNull();

			// Resume reading: the buffered binary chunks drain, uWS fires `drain`,
			// and the server delivers the exact close frame instead of 1006.
			target.ws.resume();
			const result = await target.closed;
			expect(result.code).toBe(code);
			expect(result.reason).toBe(reason);
		}

		// Never-draining peer: stays paused via `ws.pause()` so kernel + uWS
		// buffers cannot drain, and must be forcefully terminated promptly after
		// closeDrainTimeoutMs (400 ms) with server close code 1006 and zero leak.
		const stalledId = `stalled-${nonce}`;
		const stalled = await connectWs(wsUrl);
		const joinNonce = nonce++;
		stalled.ws.send(JSON.stringify({ type: 'join', id: stalledId, nonce: joinNonce }));
		await stalled.waitFor((m) => m.topic === 'bp-observer' && m.event === 'joined' && m.data?.nonce === joinNonce);

		stalled.ws.pause();
		const closing = await ask(
			{ type: 'saturate-and-close', id: stalledId, code: 4429, reason: 'stalled', stalled: true },
			'closing',
			15000
		);
		expect(closing.data.bufferedBeforeEnd).toBeGreaterThanOrEqual(65536);
		expect(closing.data.probeSendBeforeEnd).toBe(2);

		let settled = null;
		for (let i = 0; i < 60; i++) {
			const status = await ask({ type: 'status', id: stalledId }, 'status');
			if (status.data.closed !== null && status.data.liveConnections === 1) {
				settled = status.data;
				break;
			}
			await new Promise((r) => setTimeout(r, 50));
		}
		expect(settled).not.toBeNull();
		expect(settled.closed).toMatchObject({ code: 4429, reason: 'stalled' });
		expect(settled.liveConnections).toBe(1);
		expect(settled.closed.elapsedMs).toBeGreaterThanOrEqual(300);
		expect(settled.closed.elapsedMs).toBeLessThan(3000);

		stalled.ws.terminate();
	} finally {
		observer.ws.terminate();
	}
}

describeUWS('backpressure-safe close delivery on real production runtime', () => {
	let runtime = null;

	beforeAll(async () => {
		runtime = await startRealRuntime({ variant: 'closebackpressure' });
	}, 400000);

	afterAll(async () => {
		await runtime?.stop();
	});

	it('delivers 4429, 4403, and 1013 to slow readers and forcefully closes never-draining peers', async () => {
		await runBackpressureSuite(runtime.wsUrl);
	}, 30000);
});

describeUWS('backpressure-safe close delivery parity on createTestServer', () => {
	let server = null;

	beforeAll(async () => {
		server = await createTestServer({
			maxBackpressure: 65536,
			closeDrainTimeoutMs: 400,
			handler: closeBackpressureHooks
		});
	});

	afterAll(async () => {
		await server?.close();
	});

	it('delivers 4429, 4403, and 1013 to slow readers and forcefully closes never-draining peers', async () => {
		await runBackpressureSuite(server.wsUrl);
	}, 30000);
});

describe.each(serverSurfaces.filter(([name]) => name !== 'Vite dev'))('memberships while a close waits for the buffer on %s', (_name, boot) => {
	let server;
	beforeAll(async () => {
		server = await boot(closeBackpressureHooks, 'closebackpressure', { windowMs: 600_000, topic: { deliveries: 3 } });
	}, REAL_BOOT_BUDGET_MS);
	afterAll(() => server?.stop());

	it('keeps the topics for the close hook and charges for the others only', async () => {
		const reader = await connectRealClient(server.wsUrl);
		const slow = await connectRealClient(server.wsUrl);
		const answer = async (client, request, event) => {
			client.send({ ...request, id: 'slow', nonce: 1 });
			return (await client.waitFor((frame) => frame?.event === event, 5000)).parsed.data;
		};
		try {
			await answer(slow, { type: 'join' }, 'joined');
			reader.send({ type: 'subscribe', topic: 'bp:slow', ref: 1 });
			expect(await reader.waitFor((frame) => frame?.type === 'subscribed', 5000)).not.toBeNull();
			slow.ws.pause();
			// Published in the same turn as the close, one more than the ceiling admits to one reader.
			const { visited } = await answer(reader, { type: 'saturate-and-close', code: 4429, publishes: 4 }, 'closing');
			expect(visited).toBe(1);
			expect(reader.frames.filter((raw) => raw.includes('"post-close-publish"'))).toHaveLength(3);

			const closed = new Promise((resolve) => slow.ws.once('close', resolve));
			slow.ws.resume();
			expect(await closed).toBe(4429);
			await expect.poll(async () => {
				reader.frames.length = 0;
				return (await answer(reader, { type: 'status' }, 'status')).closed?.subscriptions;
			}).toEqual(['bp:slow']);
		} finally {
			reader.close();
			slow.ws.terminate();
		}
	}, 30000);
});
