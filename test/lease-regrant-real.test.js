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
import { connectRealClient, hasUWS, REAL_BOOT_BUDGET_MS, startRealRuntime } from './helpers/real-runtime.js';
import { serverSurfaces } from './helpers/server-surfaces.js';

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
		ws._socket.pause();
		teardown.push(() => ws.terminate());

		ws.send(JSON.stringify({ type: 'hello', caps: ['lease'] }));
		ws.send(JSON.stringify({ type: 'fill-buffer' }));
		// The spent-window replenish, answered while the buffer is past the limit.
		ws.send(JSON.stringify({ type: 'request-n', n: 256, queued: 1 }));
		await new Promise((r) => setTimeout(r, 300));
		ws._socket.resume();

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

	it('releases a send the bundled client queued behind the refused window', async () => {
		const url = await boot();
		/** @type {WebSocket | null} */
		let socket = null;
		const raw = [];
		// The bundled client, on a real socket the test can pause.
		class TestSocket extends WebSocket {
			constructor(target) {
				super(target);
				socket = this;
				this.on('message', (data, binary) => { if (!binary) raw.push(data.toString()); });
			}
		}
		const previous = { WebSocket: globalThis.WebSocket, window: globalThis.window };
		globalThis.WebSocket = /** @type {any} */ (TestSocket);
		const parsed = new URL(url);
		globalThis.window = /** @type {any} */ ({ location: { protocol: 'http:', host: parsed.host } });
		teardown.push(() => { globalThis.WebSocket = previous.WebSocket; globalThis.window = previous.window; });
		const client = await import('../src/client.js?lease-regrant-' + Date.now());
		const conn = client.connect({ path: parsed.pathname, reconnectInterval: 60000 });
		teardown.push(() => conn.close?.());
		// The bundled client advertises hello.ok:1, so its first window rides
		// in hello-ok; later windows are standalone lease frames.
		const window = () => raw.filter((f) => f.includes('"type":"lease"') || (f.includes('"type":"hello-ok"') && f.includes('"lease":{'))).length;
		expect(await until(() => window() >= 1 && socket !== null), 'the hello window arrives').toBe(true);
		// Stop reading and push the server past maxBackpressure, then spend the
		// window one flow-controlled send at a time: the low-water replenish is
		// answered while the buffer is full, and the last send has to queue.
		socket._socket.pause();
		socket.send(JSON.stringify({ type: 'fill-buffer' }));
		await new Promise((r) => setTimeout(r, 100));
		const unsubscribe = [];
		const topics = [];
		for (let i = 0; i <= 256; i++) {
			const topic = 'lease:held:' + i;
			topics.push(topic);
			unsubscribe.push(conn.on(topic).subscribe(() => {}));
			await new Promise((r) => setTimeout(r, 1));
		}
		teardown.push(() => { for (const u of unsubscribe) u(); });
		socket._socket.resume();
		const last = topics[topics.length - 1];
		expect(await until(() => raw.some((f) => f.includes('"subscribed"') && f.includes('"' + last + '"')), 10000),
			'the queued subscribe goes out once the re-sent window arrives').toBe(true);
	}, 60000);
});

// Frames an asynchronous delivery policy holds count against the same limit.
// When they all reach the transport at once, no drain event follows.
describe.each(serverSurfaces)('a lease window refused behind held frames on %s', (_surface, boot) => {
	it.each([
		['a spent window', { type: 'hello', caps: ['lease'] }, { type: 'request-n', n: 256, queued: 1 }],
		['the first window', null, { type: 'hello', caps: ['hello.ok:1', 'lease'] }]
	])('sends %s after them, once and ahead of coalesced values', async (_window, before, ask) => {
		const server = await boot();
		teardown.push(() => server.stop());
		const client = await connectRealClient(server.wsUrl);
		teardown.push(() => client.close());
		const answered = async () => {
			client.ws.ping();
			await new Promise((resolve) => client.ws.once('pong', resolve));
		};
		if (before) client.send(before);
		client.send({ type: 'subscribe', topic: 'held', ref: 1 });
		expect(await client.waitFor((frame) => frame?.type === 'subscribed', 2000)).not.toBeNull();
		let socket;
		server.platform.forEachSubscriber('held', (ws) => { socket = ws; });

		const decision = Promise.withResolvers();
		server.platform.authorizeDelivery(() => decision.promise, { maxPendingBytes: 256 });
		server.platform.send(socket, 'held', 'app', 'x'.repeat(300));
		server.platform.sendCoalesced(socket, { key: 'k', topic: 'held', event: 'latest', data: 1 });
		const seen = client.frames.length;
		client.send(ask);
		await answered();
		expect(client.frames.length).toBe(seen);

		decision.resolve(true);
		await client.waitFor((frame) => frame?.event === 'latest', 2000);
		await answered();
		const after = client.frames.slice(seen).map((raw) => JSON.parse(raw));
		expect(after.map((frame) => frame.event ?? frame.type)).toEqual(['app', 'lease', 'latest']);
	}, REAL_BOOT_BUDGET_MS + 10_000);

	it('sends it once there is room, even if the stream never pauses', async () => {
		const server = await boot();
		teardown.push(() => server.stop());
		const client = await connectRealClient(server.wsUrl);
		teardown.push(() => client.close());
		client.send({ type: 'hello', caps: ['lease'] });
		client.send({ type: 'subscribe', topic: 'stream', ref: 1 });
		expect(await client.waitFor((frame) => frame?.type === 'subscribed', 2000)).not.toBeNull();
		let socket;
		server.platform.forEachSubscriber('stream', (ws) => { socket = ws; });

		const decisions = [];
		server.platform.authorizeDelivery(() => new Promise((resolve) => decisions.push(resolve)), { maxPendingBytes: 2000 });
		const seen = client.frames.length;
		server.platform.send(socket, 'stream', 'big', 'x'.repeat(850));
		server.platform.send(socket, 'stream', 'tick', 1);
		client.send({ type: 'request-n', n: 256, queued: 1 });
		client.ws.ping();
		await new Promise((resolve) => client.ws.once('pong', resolve));
		for (let tick = 2; tick < 5; tick++) {
			decisions.at(-1)(true);
			expect(await client.waitFor((frame) => frame?.event === (tick === 2 ? 'big' : 'tick'), 2000)).not.toBeNull();
			server.platform.send(socket, 'stream', 'tick', tick);
			await until(() => decisions.length === tick);
		}
		// The last tick is still held.
		const sent = client.frames.slice(seen).map((raw) => JSON.parse(raw)).map((frame) => frame.event ?? frame.type);
		expect(sent).toEqual(['big', 'tick', 'lease', 'tick']);
	}, REAL_BOOT_BUDGET_MS + 10_000);
});
