import { beforeAll, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { buildFixtureOnce } from './helpers/fixture-build.js';
import { hasUWS } from './helpers/real-runtime.js';

// Each case runs in its own process: the fixture traps a global built-in for
// one call, and the built runtime must see a non-test environment.
for (const surface of ['built', 'testing', 'vite']) {
	(hasUWS || surface === 'vite' ? describe : describe.skip)('connection setup failure on ' + surface, () => {
		if (surface === 'built') beforeAll(() => { expect(buildFixtureOnce('setupfailure')).toBe(true); }, 400000);
		it.each(['early', 'platform', 'registration', 'welcome', 'refusal', 'frozen-refusal', 'frozen-setup'])('contains failure after the upgrade (%s)', mode => {
			const env = { ...process.env };
			delete env.VITEST; delete env.VITEST_WORKER_ID; delete env.VITEST_POOL_ID;
			if (env.NODE_ENV === 'test') delete env.NODE_ENV;
			const output = execFileSync(process.execPath, [fileURLToPath(new URL('./helpers/setup-failure-child.mjs', import.meta.url)), surface, mode], {
				env, encoding: 'utf8', timeout: 60000, windowsHide: true
			});
			expect(output).toContain('CONNECTION_SETUP_RECOVERED');
		}, 65000);
	});
}
