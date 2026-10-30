// sendCoalesced under `vite dev` follows the production queue: reentrant
// serialization, the self-replacement bound, the wait after pressure and the
// one-entry fast path. Driven through the real dev plugin with a real `ws`
// client; asserted on the frames the client receives and on the operational
// events the dev server emits.

import { afterEach, describe, expect, it } from 'vitest';
import { createServer } from 'node:http';
import { WebSocket } from 'ws';
import { setOperationalEventSink } from '../src/runtime/diagnostic.js';

let teardown = [];

afterEach(async () => {
	setOperationalEventSink(null);
	for (const fn of teardown.reverse()) {
		try { await fn(); } catch { /* already down */ }
	}
	teardown = [];
});

async function bootDev() {
	const { default: uws } = await import('../src/vite.js');
	const app = { platform: null, socket: null, sockets: [], httpServer: null };
	const handler = {
		init({ platform }) { app.platform = platform; },
		open(ws) { app.socket = ws; app.sockets.push(ws); }
	};
	const httpServer = createServer();
	await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
	teardown.push(() => new Promise((resolve) => { httpServer.closeAllConnections?.(); httpServer.close(() => resolve(undefined)); }));
	await uws({ allowedOrigins: '*', handler: '/virtual-ws-handler' }).configureServer({
		httpServer,
		middlewares: { stack: [], use() {} },
		config: { root: process.cwd(), logger: { warn() {}, info() {}, error() {} }, server: {} },
		async ssrLoadModule() { return { default: handler, ...handler }; }
	});
	const client = new WebSocket('ws://127.0.0.1:' + httpServer.address().port + '/ws');
	teardown.push(() => client.terminate());
	const frames = [];
	client.on('message', (data) => frames.push(JSON.parse(data.toString())));
	await new Promise((resolve, reject) => { client.once('open', resolve); client.once('error', reject); });
	await expect.poll(() => app.socket !== null && app.platform !== null, { timeout: 3000 }).toBe(true);
	app.httpServer = httpServer;
	return { ...app, frames, app };
}

const settle = (ms = 100) => new Promise((resolve) => setTimeout(resolve, ms));
const dataOf = (frames, event) => frames.filter((f) => f.event === event).map((f) => f.data);

describe('sendCoalesced on vite dev', () => {
	it('sends the newer value when toJSON replaces its own key once', async () => {
		const { platform, socket, frames } = await bootDev();
		let calls = 0;
		const value = { toJSON() { if (calls++ === 0) platform.sendCoalesced(socket, { key: 'k', topic: 't', event: 'once', data: 2 }); return 1; } };
		expect(() => platform.sendCoalesced(socket, { key: 'k', topic: 't', event: 'once', data: value })).not.toThrow();
		await settle();
		expect(dataOf(frames, 'once')).toEqual([2]);
	});

	it('drops and reports a value that queues its own key on every serialization', async () => {
		const records = [];
		setOperationalEventSink((record) => { if (record.event === 'ws.send-coalesced.unserializable') records.push(record); });
		const { platform, socket, frames } = await bootDev();
		let calls = 0;
		const loop = { toJSON() { calls++; platform.sendCoalesced(socket, { key: 'L', topic: 't', event: 'loop', data: loop }); return calls; } };
		expect(() => platform.sendCoalesced(socket, { key: 'L', topic: 't', event: 'loop', data: loop })).not.toThrow();
		await expect.poll(() => records.length, { timeout: 3000 }).toBe(1);
		expect(records[0].attributes).toMatchObject({ errorId: 'ADAPTER-ERR-COALESCED-UNSERIALIZABLE', error: { name: 'RangeError' } });
		expect(calls).toBe(8);
		await settle(200);
		expect(calls).toBe(8);
		expect(dataOf(frames, 'loop')).toEqual([]);
	});

	it('sends a key queued from inside another key\'s serialization after it, in order', async () => {
		const { platform, socket, frames } = await bootDev();
		const other = { toJSON() { platform.sendCoalesced(socket, { key: 'O2', topic: 't', event: 'second', data: 'b' }); return 'a'; } };
		platform.sendCoalesced(socket, { key: 'O1', topic: 't', event: 'first', data: other });
		await settle();
		expect(frames.filter((f) => f.event === 'first' || f.event === 'second').map((f) => f.event + '=' + f.data)).toEqual(['first=a', 'second=b']);
	});

	it('throws to the caller for a value that flushes at once and has no JSON form, and validates names first', async () => {
		const records = [];
		setOperationalEventSink((record) => records.push(record));
		const { platform, socket } = await bootDev();
		expect(() => platform.sendCoalesced(socket, { key: 'b', topic: 't', event: 'e', data: { n: 1n } })).toThrow(TypeError);
		expect(() => platform.sendCoalesced(socket, { key: 'b', topic: 'bad"name', event: 'e', data: 1 })).toThrow(/invalid character/);
		expect(records.filter((r) => r.event === 'ws.send-coalesced.unserializable')).toEqual([]);
	});

	it('releases a pressured queue when a raw publish frame is the last one written', async () => {
		const { platform, app, httpServer } = await bootDev();
		// A second client whose socket stops reading, and a peer to publish from.
		const stalled = new WebSocket('ws://127.0.0.1:' + httpServer.address().port + '/ws');
		teardown.push(() => stalled.terminate());
		const frames = [];
		stalled.on('message', (data, binary) => { if (!binary) frames.push(JSON.parse(data.toString())); });
		stalled.once('upgrade', (response) => response.socket.pause());
		await new Promise((resolve, reject) => { stalled.once('open', resolve); stalled.once('error', reject); });
		stalled.pause();
		await expect.poll(() => app.sockets.length, { timeout: 3000 }).toBe(2);
		const [peer, target] = app.sockets;
		// Past what the kernel absorbs, so the ws library itself holds bytes.
		const chunk = new Uint8Array(1024 * 1024);
		for (let i = 0; i < 64 && target.getBufferedAmount() === 0; i++) {
			target.send(chunk, true);
			await new Promise((r) => setTimeout(r, 5));
		}
		expect(target.getBufferedAmount()).toBeGreaterThan(0);
		const value = (tag) => ({ topic: 't', event: 'c', key: 'S', data: tag });
		// Meets the buffered socket: the queue now waits for the transport.
		platform.sendCoalesced(target, value('S1'));
		// A raw publish from the peer is written after it, then a newer value.
		target.subscribe('raw');
		peer.publish('raw', new Uint8Array(256 * 1024), true);
		platform.sendCoalesced(target, value('S2'));
		stalled.resume();
		await expect.poll(() => frames.filter((f) => f.event === 'c').map((f) => f.data).at(-1), { timeout: 5000 }).toBe('S2');
		// Released: the next value goes out at once.
		platform.sendCoalesced(target, { topic: 't', event: 'c', key: 'D', data: 'D1' });
		await expect.poll(() => frames.filter((f) => f.event === 'c').map((f) => f.data).at(-1), { timeout: 3000 }).toBe('D1');
	});

	it('records overwrites without serializing them while a delivery decision holds the socket', async () => {
		const { platform, socket, frames } = await bootDev();
		let release;
		const decided = new Promise((resolve) => { release = resolve; });
		platform.authorizeDelivery((_ws, delivery) => (delivery.event === 'tick' ? decided : true));
		let serializations = 0;
		const tick = (n) => ({ toJSON() { serializations++; return { n }; } });
		// The first value is offered and held behind the pending decision; every
		// later one only replaces the queued value.
		for (let n = 0; n < 100; n++) platform.sendCoalesced(socket, { key: 'tick', topic: 't', event: 'tick', data: tick(n) });
		expect(serializations).toBe(1);
		release(true);
		await expect.poll(() => dataOf(frames, 'tick').at(-1), { timeout: 3000 }).toEqual({ n: 99 });
		expect(serializations).toBe(2);
		expect(dataOf(frames, 'tick')).toEqual([{ n: 0 }, { n: 99 }]);
	});
});
