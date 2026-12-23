import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import pkg from '../package.json' with { type: 'json' };

// Run the same import the generated server uses, from outside the application.
// Keep both copies installed so the result identifies which one ran.
function start({ declared, broken = false, missingEntry = false, omitted = false, version = '20.72.0', nested = false }) {
	const base = mkdtempSync(join(tmpdir(), 'native-resolution-'));
	try {
		const app = join(base, 'app');
		const adapter = join(app, 'node_modules', pkg.name);
		const elsewhere = join(base, 'elsewhere');
		mkdirSync(join(adapter, 'src/internal'), { recursive: true });
		mkdirSync(join(adapter, 'src/runtime'), { recursive: true });
		writeFileSync(join(adapter, 'package.json'), JSON.stringify(pkg));
		for (const file of ['internal/native.js', 'internal/native-require.js', 'uws-load-hint.js', 'runtime/error-registry.js']) {
			copyFileSync(new URL('../src/' + file, import.meta.url), join(adapter, 'src', file));
		}
		const dependencies = declared ? { 'uWebSockets.js': 'file:custom' } : {};
		writeFileSync(join(app, 'package.json'), '\uFEFF' + JSON.stringify({ dependencies }));

		for (const [location, label] of [[app, 'custom'], [adapter, 'default'], [elsewhere, 'unrelated']]) {
			if (omitted && location !== elsewhere) continue;
			const directory = join(location, 'node_modules/uWebSockets.js');
			mkdirSync(directory, { recursive: true });
			writeFileSync(join(directory, 'package.json'), JSON.stringify({
				name: 'uWebSockets.js', version: location === app ? version : '20.72.0',
				exports: { require: location === app && missingEntry ? './missing.js' : nested ? './dist/index.js' : './index.js' }
			}));
			if (nested) mkdirSync(join(directory, 'dist'));
			writeFileSync(join(directory, nested ? 'dist/index.js' : 'index.js'), location === app && broken
				? 'throw new Error("custom native load failure");'
				: 'module.exports = ' + JSON.stringify(label) + ';');
		}
		const server = join(app, 'server.mjs');
		writeFileSync(server, 'import native from "svelte-adapter-uws/internal/native"; import { isMainThread, Worker } from "node:worker_threads"; ' +
			'if (isMainThread) { console.log(native); new Worker(new URL(import.meta.url)); }');
		return spawnSync(process.execPath, [server], { cwd: elsewhere, encoding: 'utf8', timeout: 10000 });
	} finally {
		rmSync(base, { recursive: true, force: true });
	}
}

describe('native transport selection', () => {
	it('uses the application dependency ahead of a nested default', () => {
		const run = start({ declared: true });
		expect(run.status, run.stderr).toBe(0);
		expect(run.stdout.trim()).toBe('custom');
	});

	it('honours adapter resolution when the application made no choice', () => {
		const run = start({ declared: false });
		expect(run.status, run.stderr).toBe(0);
		expect(run.stdout.trim()).toBe('default');
	});

	it('explains an omitted optional dependency at server startup', () => {
		const run = start({ declared: false, omitted: true });
		expect(run.status).toBe(1);
		expect(run.stderr).toContain('[ADAPTER-ERR-NATIVE-LOAD]');
		expect(run.stderr).toContain('npm install ' + pkg.optionalDependencies['uWebSockets.js']);
		expect(run.stderr).toContain("Cannot find module 'uWebSockets.js'");
	});

	it('reports a missing entry point in a required application dependency', () => {
		const run = start({ declared: true, missingEntry: true });
		expect(run.status).toBe(1);
		expect(run.stderr).toContain('[ADAPTER-ERR-NATIVE-LOAD]');
		expect(run.stderr).toContain('missing.js');
	});

	it('warns once, and not in its workers, about a version below the supported ones', () => {
		const run = start({ declared: true, version: '20.67.0' });
		expect(run.status, run.stderr).toBe(0);
		expect(run.stdout.trim()).toBe('custom');
		expect(run.stderr.split('uWebSockets.js 20.67.0 is older than 20.69.0')).toHaveLength(2);
		expect(run.stderr).toContain('Remove uWebSockets.js from the package.json of the application');
	});

	it.each([
		['the oldest supported version', { version: '20.69.0' }],
		['a later major', { version: '21.0.0' }],
		['a copy without a version', { version: null }],
		['a copy whose entry is not beside its package.json', { version: '20.67.0', nested: true }]
	])('starts without a warning on %s', (_name, change) => {
		const run = start({ declared: true, ...change });
		expect(run.status, run.stderr).toBe(0);
		expect(run.stdout.trim()).toBe('custom');
		expect(run.stderr).toBe('');
	});

	it('surfaces a broken application choice without silently loading the default', () => {
		const run = start({ declared: true, broken: true });
		expect(run.status).toBe(1);
		expect(run.stderr).toContain('[ADAPTER-ERR-NATIVE-LOAD]');
		expect(run.stderr).toContain('Native loader cause: custom native load failure');
		expect(run.stderr).toContain('npm install ' + pkg.optionalDependencies['uWebSockets.js']);
		expect(run.stderr).toContain('svelte-adapter-uws-preflight');
		expect(run.stderr).toContain('Node ' + process.version + ' (ABI ' + process.versions.modules + ')');
		expect(run.stderr).toContain(process.platform + ' ' + process.arch);
	});
});
