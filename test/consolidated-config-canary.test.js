import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { hasUWS, startRealRuntime } from './helpers/real-runtime.js';

const fixtureDir = fileURLToPath(new URL('./fixture', import.meta.url));

const describeRuntime = hasUWS ? describe : describe.skip;

describeRuntime('current sv consolidated configuration canary', () => {
	let server;

	beforeAll(async () => {
		server = await startRealRuntime({ variant: 'consolidated' });
	}, 400000);

	afterAll(async () => {
		await server?.stop();
	});

	it('produces runnable adapter output and serves the first HTTP request', async () => {
		expect(existsSync(path.join(fixtureDir, 'build-consolidated', 'index.js'))).toBe(true);
		const response = await fetch(server.httpUrl + '/');
		expect(response.status).toBe(200);
		expect(await response.text()).toContain('hello from ssr');
	});
});
