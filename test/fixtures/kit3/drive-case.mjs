// A Windows production build started from a working directory whose drive
// letter is lower case. Vite resolves its root to the disk's spelling while
// SvelteKit spells its routes from the working directory, so a handler that the
// plugin resolves under Vite's root would import the routes' modules under a
// second id and the build would carry two copies of them. Each mode builds the
// fixture that way, with the handler auto-discovered and with it named on the
// plugin, checks that src/shared.js is bundled once, and runs the production
// smoke, which checks that HTTP and WebSocket share one module instance.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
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
const out = path.join(root, 'build-drive-case');
const discovered = path.join(root, 'src', 'hooks.ws.js');
assert.equal(existsSync(discovered), false, discovered + ' must not exist');
const scratch = mkdtempSync(path.join(tmpdir(), 'uws-drive-case-'));

// Module source comments may be plain banners or region openers.
function sharedCopies(dir) {
	let copies = 0;
	for (const entry of readdirSync(dir)) {
		const file = path.join(dir, entry);
		if (statSync(file).isDirectory()) copies += sharedCopies(file);
		else if (file.endsWith('.js')) copies += (readFileSync(file, 'utf8').match(/^\/\/(?:#region)? src\/shared\.js\r?$/gm) ?? []).length;
	}
	return copies;
}

try {
	for (const mode of ['discovered', 'plugin']) {
		const record = path.join(scratch, mode + '.json');
		// The discovered handler imports the fixture's socket module, which
		// imports src/shared.js relatively, as the counter route does.
		if (mode === 'discovered') writeFileSync(discovered, "export * from './socket.js';\n");
		try {
			// cmd keeps the drive letter as typed, so the build's working
			// directory is the lower-case spelling, as in a terminal opened that way.
			const build = spawnSync(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c',
				`cd /d "${lowered}" && "${process.execPath}" "${vite}" build --config vite.drive-case.config.js`], {
				env: { ...process.env, KIT3_MODULE_TOKEN: 'fixture-secret', DRIVE_CASE_RECORD: record, DRIVE_CASE_DISCOVER: mode === 'discovered' ? '1' : '' },
				encoding: 'utf8', timeout: 180000, windowsHide: true, windowsVerbatimArguments: true
			});
			assert.ifError(build.error);
			assert.equal(build.status, 0, build.stdout + build.stderr);
		} finally {
			rmSync(discovered, { force: true });
		}
		const { cwd, root: viteRoot } = JSON.parse(readFileSync(record, 'utf8'));
		assert.equal(cwd[0], lowered[0], 'The build must run from the lower-case drive spelling');
		assert.notEqual(viteRoot[0], cwd[0], 'Vite must resolve its root to a spelling other than the working directory, or this build proves nothing');
		assert.equal(sharedCopies(path.join(out, 'server')), 1, mode + ': src/shared.js must be bundled once');
		const smoke = spawnSync(process.execPath, ['smoke.mjs', '--out', 'build-drive-case'], {
			cwd: root, env: process.env, stdio: 'inherit', timeout: 120000, windowsHide: true
		});
		assert.ifError(smoke.error);
		assert.equal(smoke.status, 0, mode + ': HTTP and WebSocket must share module state in a build from the lower-case drive');
		console.log('Drive-letter case build passed with a ' + mode + ' handler: Vite root ' + viteRoot.slice(0, 2) + ', working directory ' + cwd.slice(0, 2));
	}
} finally {
	rmSync(scratch, { recursive: true, force: true });
}
