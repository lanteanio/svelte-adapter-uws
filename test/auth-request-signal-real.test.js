// The authenticate hook's `request.signal` aborts when the client goes away
// before the answer is written, whether or not a body was sent, and (in
// production) when shutdown stops waiting. A disconnect also cancels the read
// of a Response body the hook returned, and a Response returned after the
// client left, or with a status no answer can carry, has its body cancelled
// rather than left open. Production runs the built runtime, dev runs the
// plugin inside a real Vite server; both run the fixture's hook.

import net from 'node:net';
import { once } from 'node:events';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { hasUWS, startRealRuntime } from './helpers/real-runtime.js';
import { bootViteDev } from './helpers/vite-dev.js';
import { authenticate } from './fixture/src/hooks.ws.auth-abort.js';

const describeUWS = hasUWS ? describe : describe.skip;
let serial = 0;

/** Open a request on a raw socket, so the suite decides when the client goes. */
async function openAuth(port, headers, framing, body = '') {
	const socket = net.connect(port, '127.0.0.1');
	socket.on('error', () => {});
	await once(socket, 'connect');
	socket.write([
		'POST /__ws/auth HTTP/1.1', `Host: 127.0.0.1:${port}`, 'X-Requested-With: XMLHttpRequest',
		...Object.entries(headers).map(([k, v]) => `${k}: ${v}`), framing, '', body
	].join('\r\n'));
	return socket;
}

/** Shared cases, run against each surface. */
function signalCases(surface) {
	const status = async (kind, id) => {
		const response = await fetch(surface.url() + '/__ws/auth', {
			method: 'POST',
			headers: { 'x-requested-with': 'XMLHttpRequest', 'x-body-status': '1', 'x-probe-kind': kind, 'x-body-probe': id }
		});
		expect(response.status).toBe(200);
		return response.json();
	};

	/** Hold the hook on its signal, cut the client off once it watches, and report. */
	async function holdAndLeave(framing, body, extra = {}) {
		const id = 'hold-' + ++serial;
		const socket = await openAuth(surface.port(), { 'x-body-probe': id, 'x-signal-hold': '3000', ...extra }, framing, body);
		try {
			await expect.poll(async () => (await status('hold', id))?.started).toBe(true);
			socket.destroy();
			await expect.poll(async () => (await status('hold', id))?.settled).toBe(true);
			return await status('hold', id);
		} finally { socket.destroy(); }
	}

	it('aborts the signal when a bodyless client goes away before the answer', async () => {
		const record = await holdAndLeave('Content-Length: 0');
		expect(record.aborted, 'the shipped client preflight is a bodyless POST').toBe(true);
		expect(record.reason).toBe('AbortError');
		await surface.released?.();
	});

	it('aborts the signal when the client goes away while the body is still arriving', async () => {
		const record = await holdAndLeave('Content-Length: 100', 'abc');
		expect(record.aborted).toBe(true);
		expect(record.reason).toBe('AbortError');
		await surface.released?.();
	});

	it('aborts the signal when the client goes away after its body arrived', async () => {
		const record = await holdAndLeave('Content-Length: 3', 'abc', { 'x-hold-after-body': '1' });
		expect(record.aborted).toBe(true);
		await surface.released?.();
	});

	it('leaves the signal alone for an answer that was written', async () => {
		const id = 'answered-' + ++serial;
		const response = await fetch(surface.url() + '/__ws/auth', {
			method: 'POST',
			headers: { 'x-requested-with': 'XMLHttpRequest', 'x-body-probe': id, 'x-signal-hold': '20' }
		});
		expect(response.status).toBe(204);
		await new Promise((resolve) => setTimeout(resolve, 100));
		expect(await status('hold', id)).toMatchObject({ settled: true, aborted: false });
		await surface.released?.();
	});

	it('cancels the read of a returned Response body when the client goes away', async () => {
		const id = 'stream-' + ++serial;
		const socket = await openAuth(surface.port(), { 'x-body-probe': id, 'x-response-stream': '1' }, 'Content-Length: 0');
		try {
			await expect.poll(async () => (await status('stream', id))?.started).toBe(true);
			expect((await status('stream', id)).cancelled).toBe(false);
			socket.destroy();
			await expect.poll(async () => (await status('stream', id))?.cancelled, { timeout: 3000 }).toBe(true);
		} finally { socket.destroy(); }
		await surface.released?.();
	});

	it('cancels a Response body returned after the client went away', async () => {
		const id = 'late-' + ++serial;
		const socket = await openAuth(surface.port(), { 'x-body-probe': id, 'x-response-stream': '1', 'x-late-ms': '300' }, 'Content-Length: 0');
		await expect.poll(async () => (await status('stream', id)) !== null).toBe(true);
		socket.destroy();
		await expect.poll(async () => (await status('stream', id))?.returned, { timeout: 3000 }).toBe(true);
		await expect.poll(async () => (await status('stream', id))?.cancelled, { timeout: 3000 }).toBe(true);
		await surface.released?.();
	});

	it('cancels the body of a Response whose status no answer can carry', async () => {
		const id = 'status-' + ++serial;
		const response = await fetch(surface.url() + '/__ws/auth', {
			method: 'POST',
			headers: { 'x-requested-with': 'XMLHttpRequest', 'x-body-probe': id, 'x-response-stream': '1', 'x-response-status': '103' }
		});
		expect(response.status).toBe(500);
		await response.arrayBuffer();
		await expect.poll(async () => (await status('stream', id))?.cancelled, { timeout: 3000 }).toBe(true);
		await surface.released?.();
	});
}

describeUWS('the authenticate request signal on the built runtime', () => {
	let server;
	let state;
	let lifecycle;
	beforeAll(async () => {
		server = await startRealRuntime({ variant: 'authAbort' });
		state = await import('./fixture/build-auth-abort/handler/state.js');
		lifecycle = await import('./fixture/build-auth-abort/handler/lifecycle.js');
	}, 400000);
	afterAll(async () => { await server?.stop(); });

	signalCases({
		url: () => server.httpUrl,
		port: () => server.port,
		released: () => expect.poll(() => state.requestSignals.size, { timeout: 3000 }).toBe(0)
	});

	it('aborts the signal when shutdown stops waiting, with a reason that says so', async () => {
		const id = 'shutdown-' + ++serial;
		const socket = await openAuth(server.port, { 'x-body-probe': id, 'x-signal-hold': '3000' }, 'Content-Length: 0');
		const status = async () => (await (await fetch(server.httpUrl + '/__ws/auth', {
			method: 'POST', headers: { 'x-body-status': '1', 'x-probe-kind': 'hold', 'x-body-probe': id }
		})).json());
		try {
			await expect.poll(async () => (await status())?.started).toBe(true);
			lifecycle.abortInFlightRequests();
			await expect.poll(async () => (await status())?.settled).toBe(true);
			expect(await status()).toMatchObject({ aborted: true, reason: 'AbortError', message: 'The server shut down before the request finished' });
			expect(state.requestSignals.size).toBe(0);
		} finally { socket.destroy(); }
	});
});

describe('the authenticate request signal under vite dev', () => {
	let server;
	beforeAll(async () => {
		const saved = process.env.ORIGIN;
		delete process.env.ORIGIN;
		try { server = await bootViteDev({ handler: { authenticate } }); }
		finally { if (saved !== undefined) process.env.ORIGIN = saved; }
	}, 120_000);
	afterAll(async () => { await server?.close(); });

	signalCases({
		url: () => `http://127.0.0.1:${server.port}`,
		port: () => server.port
	});
});
