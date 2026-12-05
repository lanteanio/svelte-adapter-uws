import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { runSmokeChild } from './fixture/smoke-process.mjs';

it('restores edited fixture sources after an abnormal child exit', () => {
	const fixture = mkdtempSync(join(tmpdir(), 'uws-smoke-process-'));
	try {
		const hooks = join(fixture, 'hooks.ws.js');
		const config = join(fixture, 'vite.config.js');
		const routeDir = join(fixture, 'probe');
		const route = join(routeDir, '+server.js');
		writeFileSync(hooks, 'original hooks');
		writeFileSync(config, 'original config');
		const script = `
			const { mkdirSync, unlinkSync, writeFileSync } = require('node:fs');
			const [hooks, config, routeDir, route] = process.argv.slice(1);
			writeFileSync(hooks, 'temporary hooks');
			unlinkSync(config);
			mkdirSync(routeDir);
			writeFileSync(route, 'temporary route');
			process.exit(23);
		`;
		const result = runSmokeChild(['-e', script, hooks, config, routeDir, route], 10000, [hooks, config, route], [routeDir]);
		expect(result.status).toBe(23);
		expect(readFileSync(hooks, 'utf8')).toBe('original hooks');
		expect(readFileSync(config, 'utf8')).toBe('original config');
		expect(existsSync(routeDir)).toBe(false);
	} finally {
		rmSync(fixture, { recursive: true, force: true });
	}
});
