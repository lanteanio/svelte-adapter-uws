// platform.ready on the two servers without a built runtime. The built one is
// covered where its warmup and its lifecycle states are.

import { expect, it, vi } from 'vitest';
import { hasUWS } from './helpers/real-runtime.js';
import { bootViteDev } from './helpers/vite-dev.js';

it.runIf(hasUWS)('is true on createTestServer between init and shutdown', async () => {
	const { createTestServer } = await import('../src/testing.js');
	const seen = [];
	const server = await createTestServer({
		handler: {
			init({ platform }) { seen.push(platform.ready); },
			shutdown({ platform }) { seen.push(platform.ready); }
		}
	});
	seen.push(server.platform.ready);
	await server.close();
	expect(seen).toEqual([false, true, false]);
});

it('is true in Vite dev once init has finished, and not after it failed', async () => {
	const init = Promise.withResolvers();
	let platform;
	const boot = (hook) => bootViteDev({ handler: { init: hook } });
	const dev = await boot((context) => { platform = context.platform; return init.promise; });
	try {
		await vi.waitFor(() => expect(platform).toBeDefined());
		expect(platform.ready).toBe(false);
		init.resolve();
		await vi.waitFor(() => expect(platform.ready).toBe(true));
	} finally {
		await dev.close();
	}
	expect(platform.ready).toBe(false);

	const error = vi.spyOn(console, 'error').mockImplementation(() => {});
	const failed = await boot((context) => { platform = context.platform; throw new Error('init failed'); });
	try {
		await vi.waitFor(() => expect(error).toHaveBeenCalled());
		expect(platform.ready).toBe(false);
	} finally {
		error.mockRestore();
		await failed.close();
	}
}, 30_000);
