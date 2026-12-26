// What is left for others when connections take the file descriptors: the
// ceiling by itself, and the built server with few descriptors.

import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFileSync, readdirSync } from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { createConnectionCeiling, peerKey } from '../src/runtime/utils/connection-ceiling.js';
import { variantOut } from './fixture/variants.js';
import { buildFixtureOnce } from './helpers/fixture-build.js';
import { freePort, hasUWS, startRealRuntime } from './helpers/real-runtime.js';

const v4 = (text) => new Uint8Array(text.split('.').map(Number)).buffer;
const v6 = (...hextets) => {
	const view = new DataView(new ArrayBuffer(16));
	hextets.forEach((value, i) => view.setUint16(i * 2, value));
	return view.buffer;
};
const from = (text) => ({ getRemoteAddress: () => v4(text), getRemoteAddressAsText: () => new TextEncoder().encode(text).buffer });

describe('the ceiling for connections', () => {
	const fill = (ceiling, address, count) => {
		const answers = [];
		for (let i = 0; i < count; i++) {
			const refused = ceiling.opened(from(address));
			if (refused !== null) ceiling.closed(from(address));
			answers.push(refused);
		}
		return answers;
	};

	it('leaves a quarter to others when one address takes all it can', () => {
		const ceiling = createConnectionCeiling({ limit: 1024, own: 24 });
		expect(ceiling.ceiling).toBe(872);
		expect(fill(ceiling, '203.0.113.9', 900).indexOf('address')).toBe(654);
		// Everybody else goes on, up to the ceiling for all.
		expect(fill(ceiling, '198.51.100.4', 200).every((refused) => refused === null)).toBe(true);
		expect(fill(ceiling, '192.0.2.77', 30).indexOf('process')).toBe(18);
		ceiling.closed(from('203.0.113.9'));
		expect(ceiling.opened(from('192.0.2.77'))).toBe(null);
	});

	it('finds an address that replaces the connections it had before addresses were counted', () => {
		const ceiling = createConnectionCeiling({ limit: 1024, own: 24 });
		fill(ceiling, '203.0.113.9', 436);
		expect(ceiling.counting).toBe(false);
		fill(ceiling, '203.0.113.9', 218);
		expect(ceiling.counting).toBe(true);
		for (let i = 0; i < 436; i++) ceiling.closed(from('203.0.113.9'));
		expect(fill(ceiling, '203.0.113.9', 500).indexOf('address')).toBe(436);
	});

	it.each([
		['a private address', '10.0.0.7', {}],
		['a server behind a proxy', '203.0.113.9', { proxied: true }]
	])('lets %s have all of them', (_name, address, options) => {
		const answers = fill(createConnectionCeiling({ limit: 1024, own: 24, ...options }), address, 900);
		expect(answers.indexOf('process')).toBe(872);
		expect(answers).not.toContain('address');
	});

	it('counts the connections of all workers', () => {
		const total = new Int32Array(1);
		const workers = [1, 2].map(() => createConnectionCeiling({ limit: 256, workers: 2, total, mine: new Int32Array(1) }));
		fill(workers[0], '10.0.0.7', 200);
		expect(fill(workers[1], '10.0.0.8', 30).indexOf('process')).toBe(24);
	});

	it('takes an IPv6 line for one address, and a mapped IPv4 address for itself', () => {
		expect(peerKey(v6(0x2001, 0xdb8, 1, 2, 3, 4, 5, 6))).toBe(peerKey(v6(0x2001, 0xdb8, 1, 2, 9, 9, 9, 9)));
		expect(peerKey(v6(0x2001, 0xdb8, 1, 2))).not.toBe(peerKey(v6(0x2001, 0xdb8, 1, 3)));
		expect(peerKey(v6(0, 0, 0, 0, 0, 0xffff, 0xcb00, 0x7109))).toBe(peerKey(v4('203.0.113.9')));
		expect(peerKey(v4('255.0.0.1'))).toBe(0xff000001);
	});
});

const request = (port, socket = net.connect(port, '127.0.0.1')) => new Promise((resolve) => {
	let text = '';
	const done = () => { socket.off('data', read); resolve({ socket, text }); };
	const read = (chunk) => { text += chunk; if (/\r\n\r\nOK$/.test(text)) done(); };
	socket.on('data', read).on('error', () => {}).once('close', done);
	socket.write('GET /healthz HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n');
});

describe.runIf(hasUWS && process.platform === 'linux').each([
	['one process', {}],
	['two workers', { CLUSTER_WORKERS: '2' }]
])('the built server with 256 descriptors, %s', (_name, settings) => {
	let child;
	afterEach(() => { child?.kill('SIGKILL'); });

	it('closes what is too much and goes on serving', async () => {
		expect(buildFixtureOnce()).toBe(true);
		const port = await freePort();
		const entry = path.join(fileURLToPath(new URL('./fixture', import.meta.url)), variantOut('default'), 'index.js');
		child = spawn('sh', ['-c', 'ulimit -n 256; exec "$0" "$1"', process.execPath, entry], {
			env: { ...process.env, HOST: '127.0.0.1', PORT: String(port), ORIGIN: `http://127.0.0.1:${port}`, ...settings }, stdio: ['ignore', 'pipe', 'pipe']
		});
		let output = '';
		for (const stream of [child.stdout, child.stderr]) stream.on('data', (chunk) => { output += chunk; });
		while ((output.match(/Ready for traffic/g) ?? []).length < Number(settings.CLUSTER_WORKERS ?? 1)) await once(child.stdout, 'data');

		const all = await Promise.all(Array.from({ length: 300 }, () => request(port)));
		const served = all.filter(({ text }) => text.endsWith('OK'));
		expect(served.length).toBeGreaterThan(100);
		expect(served.length).toBeLessThan(230);
		// The rest is closed, not left waiting, and the server keeps descriptors.
		expect(readdirSync(`/proc/${child.pid}/fd`).length).toBeLessThan(240);
		expect(output).toContain('runtime.connection.descriptors-low');
		const ticks = () => { const stat = readFileSync(`/proc/${child.pid}/stat`, 'utf8').split(') ')[1].split(' '); return Number(stat[11]) + Number(stat[12]); };
		const before = ticks();
		await new Promise((resolve) => setTimeout(resolve, 1000));
		expect(ticks() - before, 'hundredths of a second of CPU').toBeLessThan(50);
		expect((await request(port, served[0].socket)).text).toMatch(/OK$/);
		for (const { socket } of served) socket.destroy();
		await expect.poll(async () => (await request(port)).text).toMatch(/OK$/);
	}, 400000);
});

describe.runIf(hasUWS)('a refused upgrade', () => {
	let server;
	afterEach(async () => { await server?.stop(); });

	it('closes its connection with the answer', async () => {
		server = await startRealRuntime({ variant: 'waitingdefault' });
		const upgrade = () => new Promise((resolve) => {
			const socket = net.connect(server.port, '127.0.0.1');
			let text = '';
			socket.on('data', (chunk) => { text += chunk; if (text.startsWith('HTTP/1.1 101')) resolve({ socket, text }); });
			socket.on('close', () => resolve({ socket, text }));
			socket.write(`GET /ws HTTP/1.1\r\nHost: 127.0.0.1:${server.port}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nOrigin: http://127.0.0.1:${server.port}\r\n\r\n`);
		});
		const held = [await upgrade(), await upgrade()];
		const started = performance.now();
		const refused = await upgrade();
		expect(refused.text).toMatch(/^HTTP\/1\.1 503 .*\r\nConnection: close\r\n/s);
		// uWS closes an idle connection by itself after 10 seconds.
		expect(performance.now() - started).toBeLessThan(5000);
		for (const { socket } of held) socket.destroy();
	}, 400000);
});
