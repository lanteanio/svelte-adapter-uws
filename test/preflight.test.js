import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import pkg from '../package.json' with { type: 'json' };
import { evaluatePreflight, runPreflight } from '../scripts/preflight.js';

const nativeVersion = '20.72.0';
const good = {
	pkg,
	nodeVersion: 'v22.23.2',
	platform: 'linux',
	arch: 'x64',
	libc: { name: 'glibc', version: '2.38' },
	nativeVersion,
	nativeError: null
};

describe('consumer native preflight', () => {
	it('accepts the documented minimum platform with a working addon', () => {
		expect(evaluatePreflight(good).every((result) => result.status === 'ok')).toBe(true);
	});

	it('fails at each Node, OS/arch/libc, and native prerequisite boundary', () => {
		expect(evaluatePreflight({ ...good, nodeVersion: 'v20.19.0' }).find((r) => r.name === 'node').status).toBe('fail');
		expect(evaluatePreflight({ ...good, arch: 'riscv64' }).find((r) => r.name === 'platform').status).toBe('fail');
		expect(evaluatePreflight({ ...good, libc: { name: 'musl', version: null } }).find((r) => r.name === 'platform').status).toBe('fail');
		expect(evaluatePreflight({ ...good, libc: null }).find((r) => r.name === 'platform').status).toBe('fail');
		expect(evaluatePreflight({ ...good, nativeVersion: null, nativeError: 'wrong ABI' }).find((r) => r.name === 'uWebSockets.js').status).toBe('fail');
	});

	it.each([
		[{ name: 'glibc', version: '2.36' }, 'glibc >= 2.38'],
		[{ name: 'musl', version: null }, 'use a glibc image']
	])('keeps the platform remedy visible when the native addon also fails on %o', async (libc, remedy) => {
		const errors = [];
		const result = await runPreflight({
			pkg,
			nodeVersion: good.nodeVersion,
			platform: 'linux',
			arch: 'x64',
			libc,
			native: { nativeVersion: null, nativeError: 'addon unavailable' },
			log() {},
			error: line => errors.push(line)
		});
		expect(result.ok).toBe(false);
		expect(errors.join('\n')).toContain(remedy);
		expect(errors.at(-1)).toContain('platform, uWebSockets.js');
		expect(errors.join('\n')).not.toContain('npm install');
	});

	it.each([
		['Bun', { bun: '1.5.0' }, 'node', 'svelte-adapter-bunserve'],
		['a Node below the floor', { nodeVersion: 'v20.19.0' }, 'node', 'supported Node release'],
		['a Node ABI without a binary', { nodeVersion: 'v23.1.0' }, 'uWebSockets.js', 'no binary for Node ABI 131']
	])('offers no install on %s', (_name, change, row, fix) => {
		const nativeCause = new Error("This version of uWS.js supports only some.\n\nError: Cannot find module './uws_linux_x64_131.node'");
		const results = evaluatePreflight({ ...good, nativeVersion: null, nativeError: 'unsupported', nativeCause, ...change });
		expect(results.find((r) => r.name === row).fix).toContain(fix);
		expect(JSON.stringify(results)).not.toContain('npm install');
	});

	it('accepts an application override when the addon loads', () => {
		const result = evaluatePreflight({ ...good, nativeVersion: '20.99.0' });
		expect(result.find((r) => r.name === 'uWebSockets.js')).toEqual({
			name: 'uWebSockets.js', status: 'ok', detail: '20.99.0'
		});
	});

	it('warns about an addon below the supported versions and still succeeds', async () => {
		const lines = [];
		const result = await runPreflight({
			pkg,
			nodeVersion: good.nodeVersion,
			platform: good.platform,
			arch: good.arch,
			libc: good.libc,
			native: { nativeVersion: '20.67.0', nativeError: null },
			log: (line) => lines.push(line),
			error: (line) => lines.push(line)
		});
		expect(result.ok).toBe(true);
		expect(lines.filter((line) => line.startsWith('  WARN uWebSockets.js  20.67.0 is older than 20.69.0'))).toHaveLength(1);
		expect(lines.at(-1)).toContain('preflight OK');
		expect(evaluatePreflight({ ...good, nativeVersion: '20.69.0' }).every((row) => row.status === 'ok')).toBe(true);
	});

	it('prints one explicit success checkpoint only after every prerequisite passes', async () => {
		const lines = [];
		const result = await runPreflight({
			pkg,
			nodeVersion: good.nodeVersion,
			platform: good.platform,
			arch: good.arch,
			libc: good.libc,
			native: { nativeVersion, nativeError: null },
			log: (line) => lines.push(line),
			error: (line) => lines.push(line)
		});
		expect(result.ok).toBe(true);
		expect(lines.at(-1)).toBe('preflight OK - Node, platform/libc, and the native addon are ready.');
		expect(lines.filter((line) => line.includes('preflight OK'))).toHaveLength(1);
	});

	it('returns a failing result and fix at the prerequisite instead of continuing', async () => {
		const lines = [];
		const result = await runPreflight({
			pkg,
			nodeVersion: good.nodeVersion,
			platform: good.platform,
			arch: good.arch,
			libc: good.libc,
			native: { nativeVersion: null, nativeError: 'module did not load' },
			log: (line) => lines.push(line),
			error: (line) => lines.push(line)
		});
		expect(result.ok).toBe(false);
		expect(lines.some((line) => line.includes('preflight FAILED at prerequisite boundary'))).toBe(true);
		expect(lines.some((line) => line.includes('npm install ' + pkg.optionalDependencies['uWebSockets.js']))).toBe(true);
		expect(lines.some((line) => line.includes('preflight OK'))).toBe(false);
	});

	it('runs as a real spawned process, not a silently skipped module', async () => {
		// The CLI guard compares argv[1] to import.meta.url. Before it
		// resolved symlinks, the POSIX node_modules/.bin link made the
		// published bin a no-op that exited 0 having checked nothing - so a
		// CI step or a documented stop-condition built on it always passed.
		// Only spawning it proves the guard fires.
		const { execFileSync } = await import('node:child_process');
		const script = fileURLToPath(new URL('../scripts/preflight.js', import.meta.url));
		let output = '';
		let status = 0;
		try {
			output = execFileSync(process.execPath, [script], { encoding: 'utf8', timeout: 120000 });
		} catch (error) {
			output = String(error.stdout || '') + String(error.stderr || '');
			status = error.status ?? 1;
		}
		// Either verdict is legitimate here (the native addon may be absent);
		// what must never happen is silent success with no report at all.
		expect(output, 'the bin produced no preflight report, so its CLI guard did not fire').toMatch(/preflight/i);
		expect([0, 1]).toContain(status);
	}, 130000);
});
