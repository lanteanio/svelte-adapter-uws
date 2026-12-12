import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import pkg from '../package.json' with { type: 'json' };

// Run the same import the generated server uses, from outside the application.
// Keep both copies installed so the result identifies which one ran.
function start({ declared, broken = false, missingEntry = false }) {
	const base = mkdtempSync(join(tmpdir(), 'native-resolution-'));
	try {
		const app = join(base, 'app');
		const adapter = join(app, 'node_modules', pkg.name);
		const elsewhere = join(base, 'elsewhere');
		mkdirSync(join(adapter, 'src/internal'), { recursive: true });
		writeFileSync(join(adapter, 'package.json'), JSON.stringify(pkg));
		for (const file of ['native.js', 'native-require.js']) {
			copyFileSync(new URL('../src/internal/' + file, import.meta.url), join(adapter, 'src/internal', file));
		}
		const dependencies = declared ? { 'uWebSockets.js': 'file:custom' } : {};
		writeFileSync(join(app, 'package.json'), '\uFEFF' + JSON.stringify({ dependencies }));

		for (const [location, label] of [[app, 'custom'], [adapter, 'default'], [elsewhere, 'unrelated']]) {
			const directory = join(location, 'node_modules/uWebSockets.js');
			mkdirSync(directory, { recursive: true });
			writeFileSync(join(directory, 'package.json'), JSON.stringify({
				name: 'uWebSockets.js', version: label, exports: { require: location === app && missingEntry ? './missing.js' : './index.js' }
			}));
			writeFileSync(join(directory, 'index.js'), location === app && broken
				? 'throw new Error("custom native load failure");'
				: 'module.exports = ' + JSON.stringify(label) + ';');
		}
		const server = join(app, 'server.mjs');
		writeFileSync(server, 'import native from "svelte-adapter-uws/internal/native"; console.log(native);');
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

	it('reports a missing entry point in a required application dependency', () => {
		const run = start({ declared: true, missingEntry: true });
		expect(run.status).toBe(1);
		expect(run.stderr).toContain('missing.js');
	});

	it('surfaces a broken application choice without silently loading the default', () => {
		const run = start({ declared: true, broken: true });
		expect(run.status).toBe(1);
		expect(run.stderr).toContain('custom native load failure');
	});
});
