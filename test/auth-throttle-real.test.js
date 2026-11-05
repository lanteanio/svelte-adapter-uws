// The auth preflight's per-address rate limit answers with Retry-After.
//
// Many clients can sit behind one address, and they share this budget. The
// bundled client now reads a 429 as throttling and waits at least as long as
// the server asks (test/client-real.test.js), so the refusal has to say how
// long: about one limiter window, jittered so those clients do not all come
// back in the same second.

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import net from 'node:net';
import { hasUWS, startRealRuntime } from './helpers/real-runtime.js';

const describeUWS = hasUWS ? describe : describe.skip;

describeUWS('auth preflight rate limit on the built runtime', () => {
	let server;
	beforeAll(async () => { server = await startRealRuntime({ variant: 'default' }); }, 400000);
	afterAll(async () => { await server?.stop(); });

	it('refuses past the budget with a Retry-After of about one window', async () => {
		// The default budget is 30 per 10 s per address.
		let refused = null;
		for (let i = 0; i < 40 && refused === null; i++) {
			const res = await fetch(`${server.httpUrl}/__ws/auth`, { method: 'POST' });
			if (res.status === 429) refused = res;
		}
		expect(refused, 'the budget was reached').not.toBeNull();
		const retryAfter = Number(refused.headers.get('retry-after'));
		expect(Number.isInteger(retryAfter)).toBe(true);
		expect(retryAfter).toBeGreaterThanOrEqual(10);
		expect(retryAfter).toBeLessThan(10 + 6);
	});

	// A refusal decided before any body is read waits for a body still coming,
	// read and discarded, and keeps the connection. One declared past the drain
	// limit is not read: the refusal closes the connection.
	it.each([
		['with a chunked body', 'Transfer-Encoding: chunked\r\n\r\n4000\r\n' + 'a'.repeat(0x4000) + '\r\n0\r\n\r\n', false],
		['without a body', '\r\n', false],
		['with a body past the drain limit', `Content-Length: ${8 * 1024 * 1024 + 1}\r\n\r\n`, true]
	])('answers a refusal %s, closing only past the drain limit', async (_case, rest, closes) => {
		// Run alone too: spend the budget first.
		for (let i = 0; i < 40; i++) {
			if ((await fetch(`${server.httpUrl}/__ws/auth`, { method: 'POST' })).status === 429) break;
		}
		const result = await new Promise((resolve) => {
			let text = '';
			const socket = net.connect(server.port, '127.0.0.1', () => {
				socket.write(`POST /__ws/auth HTTP/1.1\r\nHost: 127.0.0.1:${server.port}\r\n` + rest);
			});
			const timer = setTimeout(() => { socket.destroy(); resolve({ text, closed: false }); }, 500);
			socket.on('data', (data) => { text += data.toString('latin1'); });
			socket.on('error', () => {});
			socket.on('close', () => { clearTimeout(timer); resolve({ text, closed: true }); });
		});
		expect(result.text.slice(9, 12)).toBe('429');
		expect(result.closed).toBe(closes);
	});
});
