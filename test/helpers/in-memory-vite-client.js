// In-memory RFC 6455 client wired directly to a Vite dev server's HTTP
// `upgrade` event over a paired Duplex stream. Drives `src/vite.js` through
// its real `ws` WebSocketServer, upgrade gate, and wire handlers without
// opening a loopback TCP socket.

import { randomBytes } from 'node:crypto';
import { Duplex, PassThrough } from 'node:stream';

function createDuplexPair() {
	const c2s = new PassThrough();
	const s2c = new PassThrough();
	function makeEnd(readable, writable) {
		const end = new Duplex({
			read() {},
			write(chunk, encoding, cb) { writable.write(chunk, encoding, cb); },
			final(cb) { writable.end(cb); },
			destroy(err, cb) {
				readable.destroy();
				writable.destroy();
				cb(err);
			}
		});
		readable.on('data', (chunk) => { end.push(chunk); });
		readable.on('end', () => { end.push(null); });
		readable.on('error', (err) => { end.destroy(err); });
		// Socket methods ws/http expect on an upgraded net.Socket.
		end.setTimeout = () => end;
		end.setNoDelay = () => end;
		end.setKeepAlive = () => end;
		end.ref = () => end;
		end.unref = () => end;
		end.remoteAddress = '127.0.0.1';
		end.remotePort = 0;
		return end;
	}
	return { client: makeEnd(s2c, c2s), server: makeEnd(c2s, s2c) };
}

function encodeClientFrame(opcode, payload) {
	const data = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
	const len = data.length;
	const mask = randomBytes(4);
	let header;
	if (len < 126) {
		header = Buffer.alloc(6);
		header[0] = 0x80 | opcode;
		header[1] = 0x80 | len;
		mask.copy(header, 2);
	} else if (len < 65536) {
		header = Buffer.alloc(8);
		header[0] = 0x80 | opcode;
		header[1] = 0x80 | 126;
		header.writeUInt16BE(len, 2);
		mask.copy(header, 4);
	} else {
		header = Buffer.alloc(14);
		header[0] = 0x80 | opcode;
		header[1] = 0x80 | 127;
		header.writeBigUInt64BE(BigInt(len), 2);
		mask.copy(header, 10);
	}
	const masked = Buffer.allocUnsafe(len);
	for (let i = 0; i < len; i++) masked[i] = data[i] ^ mask[i & 3];
	return Buffer.concat([header, masked]);
}

/**
 * Connect an in-memory WebSocket client directly to a booted Vite dev server.
 *
 * @param {{ httpServer: import('node:http').Server, port: number }} dev
 * @param {{ path?: string, headers?: Record<string, string> }} [options]
 */
export async function connectInMemoryViteClient(dev, options = {}) {
	const { client, server } = createDuplexPair();
	const wsPath = options.path ?? '/ws';
	const key = randomBytes(16).toString('base64');
	const host = '127.0.0.1:' + dev.port;
	const headers = {
		host,
		origin: 'http://' + host,
		upgrade: 'websocket',
		connection: 'Upgrade',
		'sec-websocket-key': key,
		'sec-websocket-version': '13',
		...(options.headers ?? {})
	};
	const rawHeaders = [];
	for (const [k, v] of Object.entries(headers)) {
		rawHeaders.push(k, String(v));
	}
	const req = {
		url: wsPath,
		method: 'GET',
		httpVersion: '1.1',
		headers,
		rawHeaders,
		socket: server
	};

	/** @type {string[]} */
	const frames = [];
	/** @type {Array<{ parsed: any, raw: string }>} */
	const parsedFrames = [];
	/** @type {Array<{ predicate: (parsed: any, raw: string) => boolean, resolve: (value: any) => void, timer: any }>} */
	const waiters = [];
	let upgraded = false;
	let closed = false;
	let buf = Buffer.alloc(0);

	function notify(raw) {
		frames.push(raw);
		let parsed = null;
		try { parsed = JSON.parse(raw); } catch { /* non-JSON */ }
		const entry = { parsed, raw };
		parsedFrames.push(entry);
		for (let i = waiters.length - 1; i >= 0; i--) {
			if (waiters[i].predicate(parsed, raw)) {
				const w = waiters.splice(i, 1)[0];
				clearTimeout(w.timer);
				w.resolve(entry);
			}
		}
	}

	function parseFrames() {
		while (buf.length >= 2) {
			const opcode = buf[0] & 0x0f;
			const masked = (buf[1] & 0x80) !== 0;
			let len = buf[1] & 0x7f;
			let offset = 2;
			if (len === 126) {
				if (buf.length < 4) return;
				len = buf.readUInt16BE(2);
				offset = 4;
			} else if (len === 127) {
				if (buf.length < 10) return;
				len = Number(buf.readBigUInt64BE(2));
				offset = 10;
			}
			const maskLen = masked ? 4 : 0;
			if (buf.length < offset + maskLen + len) return;
			const payload = buf.subarray(offset + maskLen, offset + maskLen + len);
			buf = buf.subarray(offset + maskLen + len);
			if (opcode === 0x01) {
				notify(payload.toString('utf8'));
			} else if (opcode === 0x08) {
				closed = true;
			} else if (opcode === 0x09) {
				client.write(encodeClientFrame(0x0a, payload));
			}
		}
	}

	await new Promise((resolve, reject) => {
		const timer = setTimeout(() => reject(new Error('in-memory vite upgrade timed out')), 3000);
		client.on('data', (chunk) => {
			buf = Buffer.concat([buf, chunk]);
			if (!upgraded) {
				const end = buf.indexOf('\r\n\r\n');
				if (end === -1) return;
				const head = buf.subarray(0, end).toString('utf8');
				buf = buf.subarray(end + 4);
				clearTimeout(timer);
				if (!head.startsWith('HTTP/1.1 101 ')) {
					reject(new Error('upgrade refused: ' + head.split('\r\n')[0]));
					return;
				}
				upgraded = true;
				parseFrames();
				resolve(undefined);
				return;
			}
			parseFrames();
		});
		client.on('close', () => { closed = true; });
		dev.httpServer.emit('upgrade', req, server, Buffer.alloc(0));
	});

	return {
		frames,
		parsedFrames,
		get closed() { return closed; },
		send(message) {
			const text = typeof message === 'string' ? message : JSON.stringify(message);
			client.write(encodeClientFrame(0x01, text));
		},
		waitFor(predicate, timeoutMs = 3000) {
			for (const entry of parsedFrames) {
				if (predicate(entry.parsed, entry.raw)) return Promise.resolve(entry);
			}
			return new Promise((resolve) => {
				const waiter = {
					predicate,
					resolve,
					timer: setTimeout(() => {
						const idx = waiters.indexOf(waiter);
						if (idx !== -1) waiters.splice(idx, 1);
						resolve(null);
					}, timeoutMs)
				};
				waiters.push(waiter);
			});
		},
		close() {
			if (!closed) {
				closed = true;
				try { client.write(encodeClientFrame(0x08, Buffer.alloc(0))); } catch { /* closing */ }
				client.destroy();
				server.destroy();
			}
		}
	};
}
