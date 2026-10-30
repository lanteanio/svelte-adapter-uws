// A lease window refused past the backpressure limit is sent again when the
// socket drains, on the built runtime and on createTestServer.
//
// The client answers a spent window with request-n and holds its queued sends
// until a window arrives. When the server is backed up past maxBackpressure as
// it answers, uWS drops the grant frame; nothing asks again until the client
// queues enough more sends, so a single queued send could wait forever. Here a
// client that stops reading sends hello, fills the server's outbound buffer,
// and replenishes; once it reads again, a second window must follow the backlog.

import { afterEach, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { hasUWS, startRealRuntime } from './helpers/real-runtime.js';

const describeUWS = hasUWS ? describe : describe.skip;
let teardown = [];

afterEach(async () => {
	for (const fn of teardown.reverse()) {
		try { await fn(); } catch { /* already down */ }
	}
	teardown = [];
});

function fillBuffer(ws) {
	const chunk = new Uint8Array(1024 * 1024);
	for (let i = 0; i < 64 && ws.getBufferedAmount() <= 1024 * 1024; i++) ws.send(chunk, true);
}

async function bootProduction() {
	const server = await startRealRuntime({ variant: 'default' });
	teardown.push(() => server.stop());
	return server.wsUrl;
}

async function bootTesting() {
	const { createTestServer } = await import('../src/testing.js');
	const server = await createTestServer({
		handler: {
			message(ws, { data }) {
				const msg = JSON.parse(Buffer.from(data).toString());
				if (msg.type === 'fill-buffer') fillBuffer(ws);
			}
		}
	});
	teardown.push(() => server.close());
	return server.wsUrl;
}

async function until(predicate, ms = 5000) {
	const deadline = Date.now() + ms;
	while (!predicate() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 10));
	return predicate();
}

describeUWS.each([
	{ label: 'production', boot: bootProduction },
	{ label: 'createTestServer', boot: bootTesting }
])('lease grants on $label', ({ boot }) => {
	it('re-sends a window refused past the backpressure limit once the socket drains', async () => {
		const url = await boot();
		const ws = new WebSocket(url);
		/** @type {Array<{ binary: boolean, type?: string }>} */
		const received = [];
		ws.on('message', (data, binary) => {
			if (binary) { received.push({ binary: true }); return; }
			try { received.push({ binary: false, type: JSON.parse(data.toString()).type }); } catch { /* not json */ }
		});
		ws.once('upgrade', (response) => response.socket.pause());
		await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
		ws.pause();
		teardown.push(() => ws.terminate());

		ws.send(JSON.stringify({ type: 'hello', caps: ['lease'] }));
		ws.send(JSON.stringify({ type: 'fill-buffer' }));
		// The spent-window replenish, answered while the buffer is past the limit.
		ws.send(JSON.stringify({ type: 'request-n', n: 256, queued: 1 }));
		await new Promise((r) => setTimeout(r, 300));
		ws.resume();

		const grants = () => received.filter((f) => f.type === 'lease').length;
		expect(await until(() => grants() >= 2), 'a second window arrives after the drain').toBe(true);
		// The first window came before the backlog, the re-sent one after it.
		const lastBinary = received.findLastIndex((f) => f.binary);
		expect(lastBinary).toBeGreaterThan(0);
		expect(received.findIndex((f) => f.type === 'lease')).toBeLessThan(lastBinary);
		expect(received.findLastIndex((f) => f.type === 'lease')).toBeGreaterThan(lastBinary);
		// Exactly one re-send: the drain clears the mark.
		await new Promise((r) => setTimeout(r, 200));
		expect(grants()).toBe(2);
	}, 30000);
});
