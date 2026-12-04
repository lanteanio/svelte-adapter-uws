import { execFileSync } from 'node:child_process';
import { basename, dirname, join } from 'node:path';

/** Use npm's current CLI when Node itself came from a portable install. */
export function runNpm(args, options) {
	const npmExecPath = process.env.npm_execpath;
	const npmCli = npmExecPath && basename(npmExecPath) === 'npm-cli.js' ? npmExecPath : null;
	if (npmCli) return execFileSync(process.execPath, [npmCli, ...args], options);
	if (process.platform !== 'win32') return execFileSync('npm', args, options);
	const siblingCli = join(dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js');
	return execFileSync(process.execPath, [siblingCli, ...args], options);
}
