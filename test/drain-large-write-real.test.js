import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import * as handler from './fixture/src/hooks.ws.drain.js';
import { hasUWS, REAL_BOOT_BUDGET_MS, startRealRuntime } from './helpers/real-runtime.js';
import { resetRuntimeEnv, setRuntimeEnv } from '../src/runtime/runtime.js';
import { createTestServer } from '../src/testing.js';

const stops = [];
afterEach(async () => {
	resetRuntimeEnv();
	for (const stop of stops.splice(0).reverse()) await stop();
});

async function connect(url) {
	const ws = new WebSocket(url, { perMessageDeflate: false });
	const client = { ws, frames: 0, values: [], status: null };
	ws.on('error', () => {});
	ws.on('message', (data, isBinary) => {
		if (isBinary) { client.frames++; return; }
		const message = JSON.parse(data);
		if (message.event === 'value') client.values.push(message.data.i);
		if (message.event === 'status') client.status = message.data;
	});
	await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
	stops.push(() => ws.terminate());
	return client;
}

/** Ask for more than the kernel buffers hold and start reading after they are full. */
async function requestAndReadLate(ws, type) {
	ws.pause();
	ws.send(JSON.stringify({ type }));
	await new Promise((resolve) => setTimeout(resolve, 300));
	ws.resume();
}

describe.skipIf(!hasUWS).each([
	['built production', async () => {
		const runtime = await startRealRuntime({ variant: 'drain' });
		return { wsUrl: runtime.wsUrl, stop: () => runtime.stop() };
	}],
	['createTestServer', async () => {
		const server = await createTestServer({ handler });
		return { wsUrl: server.wsUrl, stop: () => server.close() };
	}]
])('a connection without topics on %s', (_surface, boot) => {
	it('gets every large message, sent from the drain hook or coalesced, although it reads late', async () => {
		const server = await boot();
		stops.push(server.stop);

		const hook = await connect(server.wsUrl);
		const coalesced = await connect(server.wsUrl);
		await Promise.all([requestAndReadLate(hook.ws, 'frames'), requestAndReadLate(coalesced.ws, 'values')]);
		await vi.waitFor(() => expect([hook.frames, coalesced.values.length]).toEqual([300, 60]), 10_000);
		expect(coalesced.values).toEqual(Array.from({ length: 60 }, (_, i) => i));
	}, REAL_BOOT_BUDGET_MS + 20_000);

	it('ends without the drain hook when a value closes it while it is sent', async () => {
		const server = await boot();
		stops.push(server.stop);

		const client = await connect(server.wsUrl);
		client.ws.pause();
		client.ws.send('{"type":"close-while-sending"}');
		const watcher = await connect(server.wsUrl);
		await new Promise((resolve) => setTimeout(resolve, 300));
		const closed = new Promise((resolve) => client.ws.once('close', resolve));
		client.ws.resume();
		await closed;
		watcher.ws.send('{"type":"status"}');
		await vi.waitFor(() => expect(watcher.status).toEqual({ drainedAfterClose: 0 }));
	}, REAL_BOOT_BUDGET_MS + 10_000);
});

it.skipIf(!hasUWS)('sends nothing to a connection that closed after its drain event', async () => {
	const held = [];
	setRuntimeEnv({ timers: { setImmediate: (callback, ...args) => { held.push(() => callback(...args)); } } });
	const drain = vi.fn();
	let socket;
	const server = await createTestServer({ handler: { open(ws) { socket = ws; }, drain } });
	stops.push(() => server.close());
	const client = await connect(server.wsUrl);
	client.ws.pause();
	while (socket.getBufferedAmount() < 200_000) socket.send(Buffer.alloc(65536), true, false);
	const toJSON = vi.fn(() => null);
	// The first value meets the full buffer, so the second one waits for the drain.
	server.platform.sendCoalesced(socket, { key: 'first', topic: 'state', event: 'held', data: null });
	server.platform.sendCoalesced(socket, { key: 'second', topic: 'state', event: 'held', data: { toJSON } });
	expect(toJSON).not.toHaveBeenCalled();
	client.ws.resume();
	await vi.waitFor(() => expect(held.length).toBeGreaterThan(0), 5_000);

	const closed = new Promise((resolve) => client.ws.once('close', resolve));
	socket.close();
	await closed;
	for (const run of held) run();
	expect(toJSON).not.toHaveBeenCalled();
	expect(drain).not.toHaveBeenCalled();
});
