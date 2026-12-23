// uWebSockets.js 20.72.0 refuses a valid compressed message when only a part of
// its header arrives first: 6 or 7 of 8 bytes, 6 to 13 of 14. When these cuts are
// accepted as well, the library has changed: raise its minimum version and expect
// every message to arrive.
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { connect } from 'node:net';
import zlib from 'node:zlib';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { freePort, hasUWS } from './helpers/real-runtime.js';

/** A masked text frame, compressed or not. */
function frame(text, compressed) {
	let payload = Buffer.from(text);
	if (compressed) payload = zlib.deflateRawSync(payload, { finishFlush: zlib.constants.Z_SYNC_FLUSH }).subarray(0, -4);
	const long = payload.length > 65535;
	const head = Buffer.alloc(long ? 14 : 8);
	head[0] = compressed ? 0xc1 : 0x81;
	head[1] = 0x80 | (long ? 127 : 126);
	if (long) head.writeBigUInt64BE(BigInt(payload.length), 2);
	else head.writeUInt16BE(payload.length, 2);
	head.set([1, 2, 3, 4], head.length - 4);
	return Buffer.concat([head, payload.map((byte, i) => byte ^ (1 + (i & 3)))]);
}

describe.runIf(hasUWS)('a WebSocket message whose header arrives in two parts', () => {
	let listening;
	let port;
	let uWS;
	const received = new Map();
	beforeAll(async () => {
		uWS = (await import('uWebSockets.js')).default;
		port = await freePort();
		await new Promise((resolve) => {
			uWS.App().ws('/*', {
				compression: uWS.SHARED_COMPRESSOR,
				maxPayloadLength: 1024 * 1024,
				upgrade(res, req, context) {
					res.upgrade({ id: req.getUrl() }, req.getHeader('sec-websocket-key'), '', req.getHeader('sec-websocket-extensions'), context);
				},
				message(ws, message) { received.get(ws.getUserData().id)(Buffer.from(message).toString()); },
				close(ws, code) { received.get(ws.getUserData().id)(code); }
			}).listen('127.0.0.1', port, (socket) => { listening = socket; resolve(); });
		});
	});
	afterAll(() => { uWS?.us_listen_socket_close(listening); });

	/** What the server makes of `text` when `cut` bytes come first: the text, or a close code. */
	async function deliver(text, compressed, cut) {
		const id = '/' + randomBytes(8).toString('hex');
		const outcome = new Promise((resolve) => received.set(id, resolve));
		const socket = connect(port, '127.0.0.1').setNoDelay(true);
		socket.on('error', () => {});
		try {
			socket.write(`GET ${id} HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Version: 13\r\n` +
				`Sec-WebSocket-Key: ${randomBytes(16).toString('base64')}\r\nSec-WebSocket-Extensions: permessage-deflate\r\n\r\n`);
			expect(String(await once(socket, 'data'))).toMatch(/permessage-deflate/i);
			const bytes = frame(text, compressed);
			// The pong says that the server has read the first part.
			const ping = Buffer.from([0x89, 0x80, 0, 0, 0, 0]);
			socket.write(Buffer.concat([ping, bytes.subarray(0, cut)]));
			await once(socket, 'data');
			socket.write(bytes.subarray(cut));
			return await outcome;
		} finally {
			socket.destroy();
		}
	}

	const short = randomBytes(200).toString('hex');
	const long = randomBytes(80000).toString('hex');
	it.each([
		['short, not compressed', short, false, [1, 5, 6, 7, 8], []],
		['long, not compressed', long, false, [1, 5, 6, 10, 13, 14], []],
		['short, compressed', short, true, [1, 5, 8, 9], [6, 7]],
		['long, compressed', long, true, [1, 5, 14, 20], [6, 10, 13]]
	])('%s', async (_name, text, compressed, whole, refused) => {
		for (const cut of whole) expect(await deliver(text, compressed, cut) === text, `cut after ${cut}`).toBe(true);
		for (const cut of refused) expect(await deliver(text, compressed, cut), `cut after ${cut}`).toBe(1006);
	});
});
