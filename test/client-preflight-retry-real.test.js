// The auth preflight against a real HTTP server that turns it away for a while.
import { createServer } from 'node:http';
import { afterEach, describe, expect, it, onTestFinished } from 'vitest';
import { WebSocketServer } from 'ws';
import * as client from '../src/client.js';

let connection;
afterEach(() => connection?.close());

/** Answers the first preflights with these and lets the user in afterwards. */
async function connect(answers) {
	const asked = [];
	const http = createServer((_request, response) => {
		asked.push(performance.now());
		const [status, retryAfter] = answers[asked.length - 1] ?? [204];
		response.writeHead(status, retryAfter && { 'retry-after': retryAfter }).end();
	});
	const sockets = new WebSocketServer({ server: http });
	sockets.on('connection', socket => socket.send('{"type":"welcome","wireRevision":1,"sessionId":"s"}'));
	await new Promise(resolve => http.listen(0, '127.0.0.1', () => resolve()));
	const { port } = /** @type {import('node:net').AddressInfo} */ (http.address());
	onTestFinished(() => { sockets.close(); http.close(); });
	connection = client.connect({ url: `ws://127.0.0.1:${port}/ws`, auth: '/auth', reconnectInterval: 10, maxReconnectInterval: 50 });
	const seen = [], stop = client.status.subscribe(value => seen.push(value));
	onTestFinished(stop);
	return { asked, seen };
}

describe('auth preflight', () => {
	it('keeps trying through an outage without giving up', async () => {
		const { asked, seen } = await connect(Array(8).fill([503]));
		await expect.poll(() => seen.at(-1), { timeout: 5000 }).toBe('open');
		expect(asked).toHaveLength(9);
		expect(seen).not.toContain('failed');
	});

	it.each([408, 425, 503])('tries again after %i, no sooner than Retry-After', async status => {
		const { asked, seen } = await connect([[status, '1']]);
		await expect.poll(() => seen.at(-1), { timeout: 5000 }).toBe('open');
		expect(asked[1] - asked[0]).toBeGreaterThan(990);
	});

	it.each([401, 403, 404])('gives up after %i', async status => {
		const { asked, seen } = await connect([[status, '1']]);
		await expect.poll(() => seen.at(-1)).toBe('failed');
		expect(asked).toHaveLength(1);
	});
});
