// A connection that the open hook or a `ws.cork()` ends: the client reads the close
// frame and then the end of the TCP connection, whichever callback it was in.

import { connect } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as hooks from './fixture/src/hooks.ws.close-in-open.js';
import { connectRealClient, REAL_BOOT_BUDGET_MS } from './helpers/real-runtime.js';
import { serverSurfaces } from './helpers/server-surfaces.js';

/** Upgrade over plain TCP: no client library that ends the connection itself. */
function upgradeRaw(wsUrl, query) {
	const { hostname, port, pathname } = new URL(wsUrl);
	return new Promise((resolve, reject) => {
		const chunks = [];
		let heard = performance.now();
		const socket = connect({ host: hostname, port: Number(port), allowHalfOpen: true }, () => socket.write(
			`GET ${pathname}${query} HTTP/1.1\r\nHost: ${hostname}:${port}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n` +
			'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n'
		));
		socket.on('data', (chunk) => {
			heard = performance.now();
			// An empty text message, for the message hook.
			if (chunks.push(chunk) === 1 && query.includes('from=message')) socket.write(Buffer.from([0x81, 0x80, 0, 0, 0, 0]));
		});
		socket.on('end', () => { socket.destroy(); resolve({ received: Buffer.concat(chunks), silence: performance.now() - heard }); });
		socket.on('error', reject);
	});
}

// The dev server's socket library waits for the close frame of the client.
describe.each(serverSurfaces.filter(([name]) => name !== 'Vite dev'))('a connection ended in open on %s', (_surface, boot) => {
	let server;
	beforeAll(async () => { server = await boot(hooks, 'closeinopen'); }, REAL_BOOT_BUDGET_MS);
	afterAll(() => server?.stop());

	const GOODBYE = Buffer.concat([Buffer.from([0x88, 13, 4403 >> 8, 4403 & 255]), Buffer.from('user_banned')]);
	const HELLO = Buffer.from([0x81, 5, ...Buffer.from('hello')]);

	async function expectEnd(steps, query, expected) {
		const id = steps + query;
		const { received, silence } = await upgradeRaw(server.wsUrl, `?id=${encodeURIComponent(id)}&steps=${steps}${query}`);
		if (expected === null) expect(received).toHaveLength(0); // dropped with the cork
		else {
			expect(received.toString('latin1')).toMatch(/^HTTP\/1\.1 101 .*x-bye: yes\r\n.*\r\n\r\n/is);
			const welcome = '"maxPayloadLength":1048576}';
			expect(received.subarray(received.indexOf(welcome) + welcome.length)).toEqual(expected);
		}
		// uWS needs a timeout of at least two seconds to notice by itself.
		expect(silence).toBeLessThan(1000);

		const observer = await connectRealClient(server.wsUrl);
		observer.send({ id });
		const { parsed } = await observer.waitFor((frame) => frame?.event === 'calls', 3000);
		expect(parsed.data).toEqual(['open', expected === null ? 'close 1006 ' : 'close 4403 user_banned']);
		observer.close();
	}

	describe.each([['at once', 0], ['after it waited', 20]])('when the upgrade hook answers %s', (_name, wait) => {
		it.each([
			['end', GOODBYE],
			['end,again,send,subscribe', GOODBYE],
			['end,close', GOODBYE],
			['send,subscribe,end,close,end', Buffer.concat([HELLO, GOODBYE])],
			['cork,close', Buffer.concat([HELLO, GOODBYE])],
			['close,end', null]
		])('%s', async (steps, expected) => {
			await expectEnd(steps, `&wait=${wait}`, expected);
		});
	});

	it.each([
		['refuses in open, after an upgrade hook that answers at once', 'refused', 'send', 0, 1008],
		['refuses in open, after an upgrade hook that waited', 'refused', 'send', 20, 1008],
		['ends because the open hook froze it', 'frozen', 'freeze', 20, 1011]
	])('that the adapter %s', async (_name, id, steps, wait, code) => {
		const { received, silence } = await upgradeRaw(server.wsUrl, `?id=${id}&steps=${steps}&wait=${wait}`);
		const reason = Buffer.from(code === 1008 ? 'Attribution failed' : 'Open handler error');
		expect(received.subarray(-reason.length - 4)).toEqual(Buffer.concat([Buffer.from([0x88, reason.length + 2, code >> 8, code & 255]), reason]));
		expect(silence).toBeLessThan(200);
	});

	it.each([
		['timer', 'send,end'],
		['timer', 'send,end,close,send,end'],
		['timer', 'cork,close'],
		['await', 'send,end,close'],
		['message', 'send,end,close']
	])('in ws.cork(), from %s: %s', async (from, steps) => {
		await expectEnd(steps, `&from=${from}`, Buffer.concat([HELLO, GOODBYE]));
	});
});
