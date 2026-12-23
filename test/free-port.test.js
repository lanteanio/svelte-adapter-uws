import { createServer } from 'node:net';
import { expect, it } from 'vitest';
import { freePort } from './helpers/free-port.js';

const listen = (port) => new Promise((resolve, reject) => {
	const server = createServer().once('error', reject);
	server.listen(port, '127.0.0.1', () => resolve(server));
});

it('hands out ports outside the dynamic range, each one once', async () => {
	const ports = await Promise.all(Array.from({ length: 20 }, freePort));
	expect(new Set(ports).size).toBe(20);
	expect(Math.max(...ports)).toBeLessThan(32768);
	expect(Math.min(...ports)).toBeGreaterThanOrEqual(20000);
});

it('passes over a port that is in use', async () => {
	const taken = [];
	try {
		const first = await freePort();
		for (const port of [first + 1, first + 2, first + 3]) taken.push(await listen(port).catch(() => null));
		for (let i = 0; i < 3; i++) expect([first + 1, first + 2, first + 3]).not.toContain(await freePort());
	} finally {
		for (const server of taken) await new Promise((resolve) => server ? server.close(resolve) : resolve());
	}
});
