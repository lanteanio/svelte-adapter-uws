import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const fixture = new URL('../fixture/', import.meta.url);
const vite = fileURLToPath(new URL('node_modules/vite/bin/vite.js', fixture));

// Compilation has its own budget. Only a listening server can satisfy readiness.
export function buildFixture(variant) {
	const env = { ...process.env, FIXTURE_TEST_BUILD: '1' };
	if (variant) env.FIXTURE_VARIANT = variant;
	else delete env.FIXTURE_VARIANT;
	execFileSync(process.execPath, [vite, 'build'], {
		cwd: fixture, env, timeout: 180000, stdio: 'inherit', windowsHide: true
	});
}
