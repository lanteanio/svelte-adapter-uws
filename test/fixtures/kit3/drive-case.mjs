// A Windows production build started from a working directory whose drive
// letter is lower case. Vite resolves its root to the disk's spelling while
// SvelteKit spells its routes from the working directory, so a handler that the
// plugin resolves under Vite's root would import the routes' modules under a
// second id and the build would carry two copies of them. The production smoke
// then checks that HTTP and WebSocket share one module instance.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

if (process.platform !== 'win32') {
	console.log('Drive-letter case build: Windows only, skipped');
	process.exit(0);
}

const root = fileURLToPath(new URL('.', import.meta.url)).replace(/[\\/]$/, '');
const lowered = root[0].toLowerCase() + root.slice(1);
const vite = path.join(root, 'node_modules', 'vite', 'bin', 'vite.js');
const scratch = mkdtempSync(path.join(tmpdir(), 'uws-drive-case-'));
const record = path.join(scratch, 'root.json');
try {
	// cmd keeps the drive letter as typed, so the build's working directory is
	// the lower-case spelling, as in a terminal opened that way.
	const build = spawnSync(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c',
		`cd /d "${lowered}" && "${process.execPath}" "${vite}" build --config vite.drive-case.config.js`], {
		env: { ...process.env, KIT3_MODULE_TOKEN: 'fixture-secret', DRIVE_CASE_RECORD: record },
		encoding: 'utf8', timeout: 180000, windowsHide: true, windowsVerbatimArguments: true
	});
	assert.ifError(build.error);
	assert.equal(build.status, 0, build.stdout + build.stderr);
	const { cwd, root: viteRoot } = JSON.parse(readFileSync(record, 'utf8'));
	assert.equal(cwd[0], lowered[0], 'The build must run from the lower-case drive spelling');
	assert.notEqual(viteRoot[0], cwd[0], 'Vite must resolve its root to a spelling other than the working directory, or this build proves nothing');
	const smoke = spawnSync(process.execPath, ['smoke.mjs', '--out', 'build-drive-case'], {
		cwd: root, env: process.env, stdio: 'inherit', timeout: 120000, windowsHide: true
	});
	assert.ifError(smoke.error);
	assert.equal(smoke.status, 0, 'HTTP and WebSocket must share module state in a build from the lower-case drive');
	console.log('Drive-letter case build passed: Vite root ' + viteRoot.slice(0, 2) + ', working directory ' + cwd.slice(0, 2));
} finally {
	rmSync(scratch, { recursive: true, force: true });
}
