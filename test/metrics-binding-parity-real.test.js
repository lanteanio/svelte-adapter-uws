import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { hasUWS, rawUpgrade, startRealRuntime } from './helpers/real-runtime.js';

(hasUWS ? describe : describe.skip)('built handler metric registration and siege accounting', () => {
	let upfront;
	let atInit;

	beforeAll(async () => {
		upfront = await startRealRuntime({ variant: 'metricsparityconfigured' });
		atInit = await startRealRuntime({ variant: 'metricsparityhook' });
	}, 400000);

	afterAll(async () => {
		try {
			await atInit?.stop();
		} finally {
			await upfront?.stop();
		}
	});

	async function report(server) {
		const response = await fetch(server.httpUrl + '/runtime-metrics');
		expect(response.status).toBe(200);
		return response.json();
	}

	it('binds the same instrument names and types through websocket.metrics and setMetrics', async () => {
		const option = await report(upfront);
		const hook = await report(atInit);
		expect(option.boundBeforeInit).toBe(true);
		expect(hook.boundBeforeInit).toBe(false);
		expect(option.sameInstance).toBe(true);
		expect(hook.sameInstance).toBe(true);
		expect(option.instruments).toEqual(expect.arrayContaining([
			'counter:upgrade_rejected_total', 'counter:upgrade_deferred_rejected_total',
			'gauge:pressure_saturation',
			'histogram:http_request_duration_seconds'
		]));
		expect(hook.instruments).toEqual(option.instruments);
	});

	it('counts a production siege refusal without charging the capacity signal', async () => {
		const { counters } = await import('./fixture/build-metrics-parity-hook/handler/state.js');
		expect(counters.activePosture.level).toBe('siege');
		const charge = vi.spyOn(counters.activePosture, 'recordCapacityReject');
		try {
			const refusal = await rawUpgrade(atInit.port, { Origin: 'http://localhost' });
			expect(refusal.status).toBe('503');
			expect((await report(atInit)).series['upgrade_rejected_total{reason="siege"}']).toBe(1);
			expect(charge).not.toHaveBeenCalled();
		} finally {
			charge.mockRestore();
		}
	});
});
