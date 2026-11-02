#!/usr/bin/env node
/**
 * `npm run bootstrap` - clone to a tree that can actually run the suite.
 *
 * The runtime fixture and Vite compatibility fixtures have separate lockfiles
 * and dependency trees. The suite uses them to verify native serving and
 * development reloads across supported Vite generations.
 *
 * Root dependencies are installed only when node_modules is absent - the fresh
 * clone. Reinstalling them from here would have npm delete the tree underneath
 * the npm process that is running this script, which fails outright on Windows
 * file locks; when they are already present this prints the command to run
 * instead of running it.
 *
 * Ends by running the doctor, so the last thing printed is whether the machine
 * can prove anything, and its exit code is this command's exit code.
 *
 * @module scripts/bootstrap
 */
import { existsSync } from 'node:fs';
import { dirname, resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const fixture = join(root, 'test', 'fixture');

/**
 * Run `npm ci` in one directory. npm sets npm_execpath to its own entry script
 * when it runs a script, so the same npm is used rather than whatever the PATH
 * resolves - and driving it through node avoids the .cmd/shell-quoting split.
 * @param {string} cwd
 * @param {string[]} [args]
 */
function npmCi(cwd, args = []) {
	const exec = process.env.npm_execpath;
	const useExec = typeof exec === 'string' && exec.endsWith('.js') && existsSync(exec);
	const result = useExec
		? spawnSync(process.execPath, [exec, 'ci', ...args], { cwd, stdio: 'inherit' })
		: spawnSync(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['ci', ...args], { cwd, stdio: 'inherit', shell: process.platform === 'win32' });
	if (result.error) {
		console.error(`bootstrap FAILED: could not run npm in ${cwd}: ${result.error.message}`);
		process.exit(1);
	}
	if (result.status !== 0) {
		console.error(`bootstrap FAILED: \`npm ci\` in ${cwd} exited ${result.status}`);
		process.exit(result.status || 1);
	}
}

console.log('bootstrap: installing what a clone needs to run the suite');

if (existsSync(join(root, 'node_modules'))) {
	console.log('  root dependencies present (run `npm ci` yourself to refresh them).');
} else {
	console.log('  root: npm ci');
	npmCi(root);
}

console.log('  test/fixture: npm ci');
npmCi(fixture);
for (const name of ['kit3', 'svelte4']) {
	console.log('  test/fixtures/' + name + ': npm ci --install-links');
	npmCi(join(root, 'test', 'fixtures', name), ['--install-links']);
}

console.log('  doctor:');
const doctor = spawnSync(process.execPath, [join(root, 'scripts', 'doctor.js'), ...process.argv.slice(2)], {
	cwd: root, stdio: 'inherit'
});
process.exit(doctor.status === null ? 1 : doctor.status);
