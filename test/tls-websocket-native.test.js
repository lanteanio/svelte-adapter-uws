// Native uWebSockets.js 20.72.0 compatibility checks. Revisit these
// observations when upgrading the binding. Both paths use the same client.
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { findOpenssl, loopbackCertificate } from './helpers/openssl.js';
import { hasUWS } from './helpers/real-runtime.js';

const openssl = findOpenssl();
if (!openssl && (process.env.REQUIRE_UWS === '1' || process.env.CI === 'true')) {
	throw new Error('Native WebSocket TLS checks require openssl for a loopback certificate');
}

(hasUWS && openssl ? describe : describe.skip)('native WebSocket transport', () => {
	let uWS, dir, ca;
	beforeAll(async () => {
		uWS = (await import('../src/internal/native.js')).default;
		dir = mkdtempSync(join(tmpdir(), 'uws-tls-ws-'));
		ca = loopbackCertificate(openssl, dir).cert;
	});
	afterAll(() => {
		if (dir) rmSync(dir, { recursive: true, force: true });
	});

	async function loopback(secure, behavior, check) {
		const app = secure ? uWS.SSLApp({
			key_file_name: join(dir, 'loopback.key'),
			cert_file_name: join(dir, 'loopback.crt')
		}) : uWS.App();
		let client;
		try {
			app.ws('/', behavior);
			const port = await new Promise((resolve, reject) => {
				app.listen('127.0.0.1', 0, socket => {
					if (socket) resolve(uWS.us_socket_local_port(socket));
					else reject(new Error('Could not bind the WebSocket loopback listener'));
				});
			});
			const options = { signal: AbortSignal.timeout(10000) };
			client = new WebSocket((secure ? 'wss' : 'ws') + '://127.0.0.1:' + port, { ca, perMessageDeflate: false });
			let transport;
			client.once('upgrade', res => { transport = res.socket; });
			await once(client, 'open', options);
			await check(client, transport, options);
		} finally {
			client?.terminate();
			app.close();
		}
	}

	for (const secure of [false, true]) {
		const name = secure ? 'direct TLS' : 'plain TCP';

		it(name + ' checks delivery when a final send and transport shutdown share a turn', async () => {
			const seen = [];
			let finish, closeCode;
			await loopback(secure, {
				message(_ws, data) {
					const text = Buffer.from(data).toString();
					seen.push(text);
					if (text === 'go') finish();
				},
				close(_ws, code) { closeCode = code; }
			}, async (client, transport, options) => {
				// Send while the server is handling "go" so both writes are queued
				// before its next read. End the transport without a WS close frame.
				let sent = false;
				finish = () => {
					client.send('last message');
					transport.end(() => { sent = true; });
				};
				client.send('go');
				await once(client, 'close', options);
				expect(sent).toBe(true);
				expect(closeCode).toBe(1006);
				expect(seen).toEqual(secure ? ['go'] : ['go', 'last message']);
			});
		}, 15000);

		it(name + ' reports the buffered amount during a single 24 MB transfer', async () => {
			const payload = Buffer.alloc(24_000_000, 65);
			const frameBytes = payload.length + 10; // Unmasked binary frame with a 64-bit length.
			const samples = [];
			let peer;
			await loopback(secure, {
				maxBackpressure: 2 * frameBytes,
				message(ws) {
					peer = ws;
					ws.send(payload, true);
				},
				close() { peer = null; }
			}, async (client, transport, options) => {
				// Sample by actual bytes read, independent of loopback speed.
				let received = 0;
				transport.on('data', chunk => {
					received += chunk.length;
					if (peer && samples.length < 2 && received >= (samples.length + 1) * payload.length / 4) {
						samples.push(peer.getBufferedAmount());
					}
				});
				client.send('go');
				const [data, binary] = await once(client, 'message', options);
				expect(binary).toBe(true);
				expect(data.equals(payload)).toBe(true);
				expect(received).toBe(frameBytes);
				expect(samples).toHaveLength(2);
				if (secure) {
					expect(samples).toEqual([frameBytes, frameBytes]);
				} else {
					// The OS may have accepted the entire write already.
					expect(samples[0]).toBeLessThanOrEqual(frameBytes - payload.length / 4);
					expect(samples[1]).toBeLessThanOrEqual(frameBytes - payload.length / 2);
				}
				expect(peer.getBufferedAmount()).toBe(0);
			});
		}, 15000);
	}
});
