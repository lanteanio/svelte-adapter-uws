// The admin lane on the built runtime and on createTestServer: a client that
// goes away stops the read of the handler's Response body, and a Response the
// handler returns after the client left, or with a status no answer can carry,
// has its body cancelled rather than left open on its source.

import net from 'node:net';
import { once } from 'node:events';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { hasUWS, startRealRuntime } from './helpers/real-runtime.js';

const describeUWS = hasUWS ? describe : describe.skip;
let serial = 0;

async function openAdmin(port, path) {
	const socket = net.connect(port, '127.0.0.1');
	socket.on('error', () => {});
	await once(socket, 'connect');
	socket.write([`GET ${path} HTTP/1.1`, `Host: 127.0.0.1:${port}`, '', ''].join('\r\n'));
	return socket;
}

/** @param {{ port: () => number, url: () => string, record: (id: string) => any }} surface */
function cancelCases(surface) {
	it('stops reading the Response body when the client goes away', async () => {
		const id = 'read-' + ++serial;
		const socket = await openAdmin(surface.port(), '/__realtime/stream/' + id);
		try {
			await expect.poll(() => surface.record(id)?.started).toBe(true);
			expect(surface.record(id).cancelled).toBe(false);
			socket.destroy();
			await expect.poll(() => surface.record(id)?.cancelled, { timeout: 3000 }).toBe(true);
		} finally { socket.destroy(); }
	});

	it('cancels a Response body returned after the client went away', async () => {
		const id = 'late-' + ++serial;
		const socket = await openAdmin(surface.port(), '/__realtime/stream/late/' + id);
		await expect.poll(() => surface.record(id) !== undefined).toBe(true);
		socket.destroy();
		await expect.poll(() => surface.record(id)?.returned, { timeout: 3000 }).toBe(true);
		await expect.poll(() => surface.record(id)?.cancelled, { timeout: 3000 }).toBe(true);
	});

	it('cancels the body of a Response whose status no answer can carry', async () => {
		const id = 'status-' + ++serial;
		const response = await fetch(surface.url() + '/__realtime/stream/bad-status/' + id);
		expect(response.status).toBe(500);
		await response.arrayBuffer();
		await expect.poll(() => surface.record(id)?.cancelled, { timeout: 3000 }).toBe(true);
	});
}

describeUWS('admin Response bodies on the built runtime', () => {
	let server;
	beforeAll(async () => { server = await startRealRuntime({ variant: 'hookcrash' }); }, 400000);
	afterAll(async () => { await server?.stop(); });
	cancelCases({
		port: () => server.port,
		url: () => server.httpUrl,
		record: (id) => globalThis.__adminStreams?.get(id)
	});
});

describeUWS('admin Response bodies on createTestServer', () => {
	let server;
	/** @type {Map<string, any>} */
	const records = new Map();
	beforeAll(async () => {
		const { createTestServer } = await import('../src/testing.js');
		server = await createTestServer({ handler: { admin(request) {
			const path = new URL(request.url).pathname;
			const id = path.slice(path.lastIndexOf('/') + 1);
			const record = { started: false, cancelled: false, returned: false };
			records.set(id, record);
			const make = () => {
				record.returned = true;
				const response = new Response(new ReadableStream({
					pull(controller) {
						if (!record.started) {
							record.started = true;
							controller.enqueue(new Uint8Array(8));
						}
						return new Promise(() => {});
					},
					cancel() { record.cancelled = true; }
				}));
				if (path.includes('/bad-status/')) Object.defineProperty(response, 'status', { value: 103 });
				return response;
			};
			if (path.includes('/late/')) return new Promise((resolve) => setTimeout(() => resolve(make()), 300));
			return make();
		} } });
	});
	afterAll(async () => { await server?.close(); });
	cancelCases({
		port: () => server.port,
		url: () => server.url,
		record: (id) => records.get(id)
	});
});
