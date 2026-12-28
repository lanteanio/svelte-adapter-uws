import { execFileSync } from 'node:child_process';
import { statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { variantOut } from '../fixture/variants.js';

const fixture = new URL('../fixture/', import.meta.url);
const vite = fileURLToPath(new URL('node_modules/vite/bin/vite.js', fixture));

// Compilation has its own budget. Only a listening server can satisfy readiness.
export function buildFixture(variant, output) {
	const env = { ...process.env, FIXTURE_TEST_BUILD: output ? 'browser' : '1' };
	if (variant) env.FIXTURE_VARIANT = variant;
	else delete env.FIXTURE_VARIANT;
	if (output) env.FIXTURE_BROWSER_OUT = output;
	execFileSync(process.execPath, [vite, 'build'], {
		cwd: fixture, env, timeout: 180000, stdio: 'inherit', windowsHide: true
	});
	const dir = output ?? variantOut(variant ?? 'default');
	const entry = join(fileURLToPath(fixture), dir, 'index.js');
	if (!statSync(entry, { throwIfNoEntry: false })?.isFile()) {
		throw new Error(`Fixture build "${variant ?? 'default'}" produced no server at ${entry}`);
	}
	return dir;
}
