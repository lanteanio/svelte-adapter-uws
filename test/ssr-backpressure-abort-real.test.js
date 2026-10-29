import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { request } from 'node:http';
import { hasUWS, startRealRuntime } from './helpers/real-runtime.js';

const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

function readPrefix(url, options) {
	return new Promise((resolve, reject) => {
		const req = request(url, options, response => {
			response.once('data', chunk => {
				response.pause();
				resolve({ response, chunk });
			});
			response.on('error', error => { if (error.code !== 'ECONNRESET') reject(error); });
		});
		req.on('error', reject);
		req.setTimeout(10000, () => req.destroy(new Error('Stream prefix timed out')));
		req.end();
	});
}

(hasUWS ? describe : describe.skip)('aborted native response drains', () => {
	let server;
	beforeAll(async () => { server = await startRealRuntime(); }, 400000);
	afterAll(async () => { await server?.stop(); });
	for (const lane of ['anonymous', 'credentialed', 'post']) {
		it(`${lane} releases the body reader when an aborted client was holding backpressure`, async () => {
			const options = lane === 'post' ? { method: 'POST' } : lane === 'credentialed' ? { headers: { cookie: 'session=test' } } : {};
			const { response, chunk } = await readPrefix(server.httpUrl + '/backpressure-abort', options);
			const stats = async () => (await fetch(server.httpUrl + '/backpressure-abort?stats')).json();
			try {
				expect(response.statusCode).toBe(200);
				expect(chunk.length).toBeGreaterThan(0);
				expect(chunk.every(byte => byte === 0x62)).toBe(true);
				let previous = await stats();
				let held;
				let stableIntervals = 0;
				const pressureDeadline = Date.now() + 3000;
				do {
					await pause(100);
					held = await stats();
					stableIntervals = held.produced === previous.produced ? stableIntervals + 1 : 0;
					if (stableIntervals === 2) break;
					previous = held;
				} while (Date.now() < pressureDeadline);
				expect(stableIntervals, 'the synchronous producer must stop behind the paused client').toBe(2);
				expect(held.produced).toBeGreaterThan(chunk.length);
				expect(held.produced).toBeLessThan(64 * 1024 * 1024);
				expect(held.locked).toBe(true);
				response.socket.resetAndDestroy();
				const releaseDeadline = Date.now() + 1500;
				let released;
				do { released = await stats(); if (released.cancelled && !released.locked) break; await pause(20); }
				while (Date.now() < releaseDeadline);
				expect(released.cancelled).toBe(true);
				expect(released.locked, 'the aborted body reader must be released before the 30-second drain timeout').toBe(false);
			} finally { response.destroy(); }
		});
	}
});
