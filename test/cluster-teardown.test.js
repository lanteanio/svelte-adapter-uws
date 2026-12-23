// A cluster worker thread holds uWS's untracked libuv socket handles, so a bare
// process.exit() (or worker.terminate()) in a worker that still holds a uWS App
// aborts the WHOLE process ("uv_loop_close() while having open handles"). The fix
// (src/runtime/index.js exitWorkerClean) closes the App + lets one real loop turn
// run before exiting. This proves both halves via a real subprocess.
//
// Gated to Linux with a loadable uWS binding: reuseport (the crash's production
// context) is Linux-only, the abort only reproduces on Linux's worker teardown,
// and the binding needs glibc>=2.38. Skips elsewhere (Windows/mac/old-glibc),
// so the default dev + CI matrix stays green; run it on an ubuntu-24.04/trixie
// runner (or the Docker node:trixie-slim image) for real coverage.

import { describe, it, expect } from 'vitest';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const probe = fileURLToPath(new URL('./cluster-teardown-probe.mjs', import.meta.url));
const PROBE_TIMEOUT_MS = 20000;

function bindingLoads() {
	try {
		createRequire(import.meta.url).resolve('uWebSockets.js');
		return true;
	} catch {
		return false;
	}
}

function run(mode) {
	// The control deliberately aborts. Don't spend the probe deadline writing
	// a core dump. exec preserves Node's exit signal for the parent.
	const result = spawnSync('sh', ['-c', 'ulimit -c 0 && exec "$@"', '_', process.execPath, probe, mode], {
		encoding: 'utf8',
		timeout: PROBE_TIMEOUT_MS
	});
	if (result.error) throw result.error;
	return result;
}

const canRun = process.platform === 'linux' && bindingLoads();

describe.skipIf(!canRun)('cluster worker native teardown', () => {
	it('the clean discipline (app.close + one loop turn + exit) exits 0 with a live connection', () => {
		const r = run('clean');
		expect(r.status, r.stderr).toBe(0);
	}, PROBE_TIMEOUT_MS + 5000);

	it('control: a bare process.exit in a worker holding a uWS App aborts the process', () => {
		const r = run('bare');
		expect(r.signal, r.stderr).toBe('SIGABRT');
		expect(r.stderr).toMatch(/uv loop at .* has open handles:[\s\S]*\bpoll \(active\)/);
	}, PROBE_TIMEOUT_MS + 5000);
});
