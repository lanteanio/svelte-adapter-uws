// ADAPTER-ERR-POSTURE-EXPORT-DISABLED, the post-listen shape. No real socket
// produces it on cue, so the server is a real one and only the error event is
// emitted by the test: the shape wording, the reader teardown, the listener
// close and the path release are all observed from outside.

import { describe, it, expect, vi, afterEach } from 'vitest';
import { once } from 'node:events';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const servers = [];
vi.mock('node:net', async (original) => {
	const net = /** @type {any} */ (await original());
	return { ...net, createServer: (...args) => { const server = net.createServer(...args); servers.push(server); return server; } };
});

const { startPostureExport } = await import('../src/runtime/utils/posture-export.js');

afterEach(() => vi.restoreAllMocks());

describe('ADAPTER-ERR-POSTURE-EXPORT-DISABLED: a socket error after a successful listen', () => {
	it('names the shape, drops the readers, closes the listener, and releases the path', async () => {
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		const windows = process.platform === 'win32';
		const dir = mkdtempSync(join(tmpdir(), 'posture-error-'));
		const path = windows ? '\\\\.\\pipe\\posture-error-' + process.pid : join(dir, 'p.sock');
		const exporter = startPostureExport(path, () => ({ v: 1, posture: 'normal' }));
		try {
			await once(servers[0], 'listening');
			const readers = [connect(path), connect(path)];
			await Promise.all(readers.map((reader) => once(reader, 'data')));
			expect(exporter.clientCount()).toBe(2);

			const dropped = readers.map((reader) => once(reader, 'close'));
			servers[0].emit('error', new Error('accept failed'));
			await Promise.all(dropped);

			expect(warn.mock.calls.map((c) => String(c[0]))).toEqual([
				expect.stringContaining('[ADAPTER-ERR-POSTURE-EXPORT-DISABLED]')
			]);
			expect(String(warn.mock.calls[0][0])).toContain('socket error on ' + path + ': accept failed');
			expect(exporter.clientCount()).toBe(0);
			expect(servers[0].listening).toBe(false);
			if (!windows) expect(existsSync(path)).toBe(false);
			// And inert: the sampler keeps calling broadcast without effect.
			expect(() => exporter.broadcast()).not.toThrow();
		} finally {
			exporter.close();
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
