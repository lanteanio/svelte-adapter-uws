// `platform.topic(name)` is a shorthand for `platform.publish`, so its events go
// through whatever an application or a library puts in place of that method.

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { REAL_BOOT_BUDGET_MS } from './helpers/real-runtime.js';
import { serverSurfaces } from './helpers/server-surfaces.js';

describe.each(serverSurfaces)('platform.topic on %s', (_surface, boot) => {
	let server, platform;
	beforeAll(async () => { server = await boot(); platform = server.platform; }, REAL_BOOT_BUDGET_MS);
	afterAll(() => server?.stop());

	it('calls the current platform.publish, also from a helper taken before', () => {
		const orders = platform.topic('orders');
		const { publish } = platform;
		const calls = [];
		platform.publish = (...call) => { calls.push(call); return 'wrapped'; };
		try {
			expect(platform.topic('orders')).toBe(orders);
			const options = { seq: false };
			expect(orders.created({ id: 1 }, options)).toBe('wrapped');
			expect(orders.increment()).toBe('wrapped');
			expect(platform.topic('other').publish('done', 2)).toBe('wrapped');
			expect(calls).toEqual([['orders', 'created', { id: 1 }, options], ['orders', 'increment', 1, undefined], ['other', 'done', 2, undefined]]);
		} finally {
			platform.publish = publish;
		}
		orders.created({ id: 2 });
		expect(calls).toHaveLength(3);
	});
});
