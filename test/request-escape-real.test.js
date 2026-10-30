// The rejection handler at the end of the SSR and authenticate lanes' promise
// chains, on a real uWS response: a rejection that escapes the lane closes a
// response that is still open, releases the request either way, and records an
// invariant violation (thrown here, under the test runner) instead of leaving
// an unhandled rejection to end the process.

import { createRequire } from 'node:module';
import net from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { hasUWS } from './helpers/real-runtime.js';
import { settleEscapedRequest } from '../src/runtime/handler/http-helpers.js';
import { readAssertionCounts } from '../src/runtime/utils/assertions.js';

const describeUWS = hasUWS ? describe : describe.skip;

/** Send one request on a raw socket; resolve with the bytes and whether the server closed. */
function exchange(port, path) {
	return new Promise((resolve) => {
		const socket = net.connect(port, '127.0.0.1');
		let received = '';
		const timer = setTimeout(() => { socket.destroy(); resolve({ received, closed: false }); }, 2000);
		socket.on('data', (d) => { received += d.toString('latin1'); });
		socket.on('close', () => { clearTimeout(timer); resolve({ received, closed: true }); });
		socket.on('error', () => {});
		socket.on('connect', () => socket.write(`GET ${path} HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n`));
	});
}

describeUWS('a rejection that escapes a request lane', () => {
	const uWS = hasUWS ? createRequire(import.meta.url)('uWebSockets.js') : null;
	let listen;
	let port;
	const outcomes = [];

	const settle = (res, state) => {
		const outcome = { done: false, thrown: null };
		outcomes.push(outcome);
		try {
			settleEscapedRequest(res, state, 'test.request-escaped', new Error('escaped'), () => { outcome.done = true; });
		} catch (error) { outcome.thrown = error; }
	};

	beforeAll(async () => {
		const app = uWS.App();
		app.get('/pending', (res) => {
			const state = { aborted: false };
			res.onAborted(() => { state.aborted = true; });
			setTimeout(() => settle(res, state), 10);
		});
		app.get('/ended', (res) => {
			const state = { aborted: false };
			res.onAborted(() => { state.aborted = true; });
			res.cork(() => res.end('ok'));
			setTimeout(() => settle(res, state), 10);
		});
		await new Promise((resolve) => app.listen('127.0.0.1', 0, (socket) => { listen = socket; resolve(undefined); }));
		port = uWS.us_socket_local_port(listen);
	});
	afterAll(() => { if (listen) uWS.us_listen_socket_close(listen); });

	it('closes a response that is still open, releases the request and records the escape', async () => {
		const before = readAssertionCounts().get('test.request-escaped') ?? 0;
		const { received, closed } = await exchange(port, '/pending');
		expect(received, 'nothing is written for the escaped request').toBe('');
		expect(closed, 'the connection is closed rather than left hanging').toBe(true);
		const outcome = outcomes.at(-1);
		expect(outcome.done).toBe(true);
		expect(outcome.thrown?.message).toBe('adapter-uws assert: test.request-escaped');
		expect(readAssertionCounts().get('test.request-escaped')).toBe(before + 1);
	});

	it('leaves an answer that already ended alone and still releases the request', async () => {
		const { received } = await exchange(port, '/ended');
		expect(received).toMatch(/^HTTP\/1\.1 200 OK\r\n[\s\S]*\r\n\r\nok$/);
		await expect.poll(() => outcomes.length).toBeGreaterThan(1);
		const outcome = outcomes.at(-1);
		expect(outcome.done).toBe(true);
		expect(outcome.thrown?.message).toBe('adapter-uws assert: test.request-escaped');
	});
});
