import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { COLD_ROUTE_EXTRA_MS, RESTART_SMOKE_MODES } from './smoke-timing.mjs';

export function runSmokeChild(args, timeout, files, directories) {
	const originals = files.map(file => [file, existsSync(file) ? readFileSync(file) : null]);
	const absentDirectories = directories.filter(directory => !existsSync(directory));
	try {
		return spawnSync(process.execPath, args, { stdio: 'inherit', timeout, killSignal: 'SIGKILL' });
	} finally {
		// A timed-out process is terminated before its own finally can run.
		for (const [file, original] of originals) {
			const current = existsSync(file) ? readFileSync(file) : null;
			if (original === null) {
				if (current !== null) unlinkSync(file);
			} else if (current === null || !original.equals(current)) {
				writeFileSync(file, original);
			}
		}
		for (const directory of absentDirectories) {
			if (existsSync(directory)) rmdirSync(directory);
		}
	}
}

export function restartSmokePaths(fixture) {
	const kit3 = existsSync(resolve(fixture, 'src/socket.js'));
	const routeDir = resolve(fixture, 'src/routes/restart-proof');
	return {
		hooks: resolve(fixture, 'src', kit3 ? 'socket.js' : 'hooks.ws.js'),
		dependency: resolve(fixture, 'src/restart-proof-state.js'),
		routeDir,
		route: resolve(routeDir, '+server.js')
	};
}

export function runRestartSmoke(fixture) {
	const { hooks, dependency, routeDir, route } = restartSmokePaths(fixture);
	const script = fileURLToPath(new URL('./restart-smoke.mjs', import.meta.url));
	for (const mode of RESTART_SMOKE_MODES) {
		const result = runSmokeChild(
			[script, '--fixture', fixture, '--mode', mode],
			45000 + 3 * COLD_ROUTE_EXTRA_MS,
			[hooks, dependency, route, hooks + '.next'],
			[routeDir]
		);
		assert.equal(result.status, 0, mode + ' restart failed: ' + (result.error?.message ?? ''));
	}
}
