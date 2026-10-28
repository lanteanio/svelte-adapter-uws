import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { createConnection } from 'node:net';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

const installed = spawnSync('bun', ['--version'], { encoding: 'utf8', windowsHide: true });
if (process.env.REQUIRE_BUN === '1' && installed.status !== 0) throw new Error('Bun is required for the header provenance probe');

(installed.status === 0 ? describe : describe.skip)('Bun Fetch header provenance over actual HTTP', () => {
	let child;
	let lines;
	let port;
	beforeAll(async () => {
		child = spawn('bun', [fileURLToPath(new URL('./helpers/bun-header-provenance.js', import.meta.url))], {
			windowsHide: true, stdio: ['ignore', 'pipe', 'pipe']
		});
		lines = createInterface({ input: child.stdout });
		const [line] = await once(lines, 'line', { signal: AbortSignal.timeout(5000) });
		port = Number(line);
		expect(port).toBeGreaterThan(0);
	});
	afterAll(async () => {
		lines?.close();
		if (child && child.exitCode === null && child.signalCode === null) {
			const exited = once(child, 'exit', { signal: AbortSignal.timeout(5000) });
			child.kill();
			await exited;
		}
	});

	function request(headers) {
		return new Promise((resolve, reject) => {
			const socket = createConnection({ host: '127.0.0.1', port });
			let text = '';
			socket.setTimeout(3000, () => socket.destroy(new Error('Header probe timed out')));
			socket.on('error', reject);
			socket.on('data', bytes => {
				text += bytes.toString();
				if (text.length > 65536) socket.destroy(new Error('Header probe response exceeded its bound'));
			});
			socket.on('connect', () => socket.write('GET / HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n' + headers + '\r\n\r\n'));
			socket.on('end', () => {
				try {
					expect(text.startsWith('HTTP/1.1 200 ')).toBe(true);
					resolve(JSON.parse(text.slice(text.indexOf('\r\n\r\n') + 4)));
				} catch (error) { reject(error); }
			});
		});
	}

	it.each(['Origin', 'Content-Type', 'Authorization', 'Proxy-Authorization'])('exposes the same %s value and count for one joined line and two lines', async (name) => {
		const single = await request(name + ': a, b');
		const repeated = await request(name + ': a\r\n' + name + ': b');
		expect(repeated).toEqual(single);
		expect(repeated.headers[name.toLowerCase()]).toBe('a, b');
		expect(repeated.count).toBe(3);
		expect(repeated.rawHeaders).toBeNull();
	});

	it.each(['Authorization', 'Proxy-Authorization'])('keeps legal credential commas indistinguishable from repeated %s lines', async (name) => {
		const credential = 'Digest username="a", realm="b", nonce="c", uri="/", response="0123456789abcdef0123456789abcdef"';
		const single = await request(name + ': ' + credential);
		const repeated = await request(name + ': ' + credential.replace(', realm=', '\r\n' + name + ': realm='));
		expect(single.headers[name.toLowerCase()]).toBe(credential);
		expect(repeated).toEqual(single);
	});
});
