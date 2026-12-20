import { expect, it } from 'vitest';
import { hasUWS, startRealRuntime } from './helpers/real-runtime.js';

(hasUWS ? it : it.skip)('serves a built-in counter from init through the application snapshot route', async () => {
	const server = await startRealRuntime({ variant: 'default', env: { BUILTIN_METRICS_INIT: '1' } });
	try {
		const response = await fetch(server.httpUrl + '/runtime-metrics');
		expect(response.status).toBe(200);
		const { snapshotText } = await response.json();
		expect(snapshotText).toMatch(/^app_init_total 1$/m);
		expect(snapshotText).toMatch(/^metrics_snapshot_workers_expected 1$/m);
	} finally {
		await server.stop();
	}
}, 400000);
