// Who the built server turns away in front of a new WebSocket connection.

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { connectRealClient, hasUWS, rawUpgrade, startRealRuntime } from './helpers/real-runtime.js';
import { variantOut } from './fixture/variants.js';

const describeUWS = hasUWS ? describe : describe.skip;
const OWN = 'http://allowed.test';
// The variant's sampleIntervalMs. The server runs on this event loop, so its
// samples and these pauses slow down together on a busy machine.
const SAMPLE = 200;

describeUWS('the door for new WebSocket connections (built runtime)', () => {
	/** @type {Awaited<ReturnType<typeof startRealRuntime>>} */
	let server;
	/** @type {any} */
	let platform;

	beforeAll(async () => {
		server = await startRealRuntime({
			variant: 'upgradedoor',
			env: { ADDRESS_HEADER: 'x-forwarded-for', ORIGIN: OWN }
		});
		({ platform } = await import(new URL('./fixture/' + variantOut('upgradedoor') + '/handler/platform.js', import.meta.url).href));
	}, 400000);

	afterAll(async () => {
		await server?.stop();
	});

	const from = (/** @type {string} */ address, origin = OWN) => ({ 'x-forwarded-for': address, origin });
	const attempt = async (/** @type {Record<string, string>} */ headers) => (await rawUpgrade(server.port, headers)).status;

	const pause = (/** @type {number} */ ms) => new Promise((resolve) => setTimeout(resolve, ms));

	it('leaves upgrades with a foreign origin out of the limit per address', async () => {
		const foreign = from('203.0.113.20', 'http://other.example');
		// More of them than places: a refused one keeps none.
		for (let i = 0; i < 10; i++) expect(await attempt(foreign)).toBe('403');
		expect(await attempt(from('203.0.113.20'))).toBe('101');

		// Accepted origins count, whatever the hook then answers.
		const refusedByHook = { ...from('203.0.113.20'), cookie: 'token=reject' };
		for (let i = 0; i < 9; i++) expect(await attempt(refusedByHook)).toBe('401');
		expect(await attempt(refusedByHook)).toBe('429');
		expect(await attempt(foreign)).toBe('403');
	});

	it('counts upgrades without an origin before the upgrade hook runs', async () => {
		const headers = { 'x-forwarded-for': '203.0.113.30', cookie: 'token=reject' };
		for (let i = 0; i < 10; i++) expect(await attempt(headers)).toBe('401');
		expect(await attempt(headers)).toBe('429');
	});

	it('leaves siege after a rush while one connection still holds many topics', async () => {
		const holder = await connectRealClient(server.wsUrl, { headers: from('203.0.113.1') });
		const others = [];
		try {
			holder.send({ type: 'subscribe-batch', topics: Array.from({ length: 240 }, (_, i) => 't' + i) });
			while (platform.protection !== 'elevated') await pause(SAMPLE);

			for (let i = 2; i <= 4; i++) others.push(await connectRealClient(server.wsUrl, { headers: from('203.0.113.' + i) }));
			while (platform.protection !== 'siege') {
				await pause(SAMPLE / 4);
				const answers = await Promise.all(Array.from({ length: 8 }, () => attempt(from('203.0.113.5'))));
				expect(new Set(answers)).toEqual(new Set(['503']));
			}

			for (const client of others) client.close();
			while (platform.connections > 1) await pause(5);
			// Newcomers keep coming at the rate that raises siege: what siege
			// itself refuses is no reason to stay in it.
			let tries = 0;
			let answers;
			do {
				await pause(SAMPLE);
				answers = await Promise.all(Array.from({ length: 4 }, () => attempt(from('203.0.113.6'))));
			} while (!answers.includes('101') && ++tries < 15);
			expect(answers, 'three of four places are free').toContain('101');
			expect(platform.pressure.subscriberRatio).toBeGreaterThanOrEqual(50);
			expect(platform.protection).toBe('elevated');
		} finally {
			for (const client of [holder, ...others]) client.close();
		}
	}, 60000);
});
