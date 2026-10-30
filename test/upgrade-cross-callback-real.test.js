import { beforeAll, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { buildFixtureOnce } from './helpers/fixture-build.js';
import { hasUWS } from './helpers/real-runtime.js';

// An upgrade hook may settle from inside another connection's callback: a
// shared lookup that a later request resolves, or a second upgrade releasing
// the first. Completing that upgrade on the spot hands the other request's
// parser the wrong socket and leaves a cork held across the loop turn, which
// uWS answers by terminating the process. Each surface runs in its own child
// process, so a regression fails this case instead of taking the worker down.
for (const surface of ['built', 'testing']) {
	(hasUWS ? describe : describe.skip)('upgrades settled inside another callback on ' + surface, () => {
		if (surface === 'built') beforeAll(() => { expect(buildFixtureOnce('upgradelanes')).toBe(true); }, 400000);
		it('completes both upgrades and keeps serving', () => {
			const env = { ...process.env };
			delete env.VITEST; delete env.VITEST_WORKER_ID; delete env.VITEST_POOL_ID;
			if (env.NODE_ENV === 'test') delete env.NODE_ENV;
			const child = spawnSync(process.execPath, [fileURLToPath(new URL('./helpers/cross-upgrade-child.mjs', import.meta.url)), surface], {
				env, encoding: 'utf8', timeout: 60000, windowsHide: true
			});
			const output = child.stdout + child.stderr;
			expect(output).not.toContain('Cork buffer must not be held');
			expect(output).toContain('CROSS_CALLBACK_UPGRADES_COMPLETED');
			expect(child.status).toBe(0);
		}, 65000);
	});
}
