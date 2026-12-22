// `maxConnectionsPerIp` refuses with a 429. When the refused address is the
// one every client of an unconfigured proxy shares, the log says so once and
// names the option. PROXY-protocol gives one client a public address here.

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import net from 'node:net';
import { hasUWS, startRealRuntime } from './helpers/real-runtime.js';

/** A PROXY protocol v2 preamble for 203.0.113.7. */
const PUBLIC_CLIENT = Buffer.from('0d0a0d0a000d0a515549540a' + '21' + '11' + '000c' + 'cb007107' + '7f000001' + '1388' + '0bb8', 'hex');
const REQUEST = 'GET /ws HTTP/1.1\r\nHost: localhost\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n' +
	'Sec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n';

(hasUWS ? describe : describe.skip)('the warning about clients that share a proxy address', () => {
	let server;
	let warn;
	beforeAll(async () => {
		warn = vi.spyOn(console, 'warn');
		server = await startRealRuntime({ variant: 'addresscapacity', env: { PROXY_PROTOCOL: '1', TRUSTED_PROXIES: '127.0.0.1' } });
	}, 400000);
	afterAll(async () => {
		warn?.mockRestore();
		await server?.stop();
	});

	/** The statuses of two upgrades from one address, both connections closed again. */
	const pair = async (preamble = Buffer.alloc(0)) => {
		const answers = await Promise.all([0, 1].map(() => new Promise((resolve, reject) => {
			const socket = net.connect(server.port, '127.0.0.1', () => socket.write(Buffer.concat([preamble, Buffer.from(REQUEST)])));
			socket.once('data', (chunk) => resolve({ socket, status: Number(chunk.toString('latin1').split(' ')[1]) }));
			socket.on('error', reject);
		})));
		for (const { socket } of answers) socket.destroy();
		return answers.map(answer => answer.status).sort();
	};
	const warnings = () => warn.mock.calls.map(([line]) => String(line)).filter(line => line.includes('GLOBAL cap'));

	it('names maxConnectionsPerIp once for a loopback client and never for a public one', async () => {
		expect(await pair(PUBLIC_CLIENT)).toEqual([101, 429]);
		expect(warnings()).toEqual([]);
		// The variant has two connections in all, so a pair waits for the last one.
		for (let i = 0; i < 2; i++) await expect.poll(() => pair(), { timeout: 10000 }).toEqual([101, 429]);
		expect(warnings()).toHaveLength(1);
		expect(warnings()[0]).toContain('keyed on a loopback client address (127.0.0.1) while ADDRESS_HEADER is unset');
		expect(warnings()[0]).toContain('the per-IP `upgradeAdmission.maxConnectionsPerIp` becomes a single GLOBAL cap');
		expect(warnings()[0]).toContain('websocket.upgradeAdmission.maxConnectionsPerIp: 0 to disable');
		expect(warnings()[0]).not.toContain('upgradeRateLimit');
	}, 30000);
});
