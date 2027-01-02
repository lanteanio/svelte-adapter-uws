// What a call that goes through all connections asks each of them, on the built server.

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { connectRealClient, hasUWS, startRealRuntime } from './helpers/real-runtime.js';

describe.skipIf(!hasUWS)('a call that goes through all connections', () => {
	/** @type {any} */
	let runtime, platform, wsConnections;
	beforeAll(async () => {
		runtime = await startRealRuntime({ variant: 'default' });
		const base = new URL('./fixture/build/handler/', import.meta.url);
		({ platform } = await import(new URL('platform.js', base).href));
		({ wsConnections } = await import(new URL('state.js', base).href));
	}, 60_000);
	afterAll(() => runtime?.stop());

	it('reads the user data of each without a call to the transport', async () => {
		const clients = await Promise.all([1, 2, 3].map(() => connectRealClient(runtime.wsUrl)));
		await expect.poll(() => wsConnections.size).toBe(3);
		const sockets = [...wsConnections], known = sockets.map((ws) => ws.getUserData());
		let asked = 0;
		for (const ws of sockets) {
			const read = ws.getUserData;
			ws.getUserData = function () { asked++; return read.call(this); };
		}
		/** @type {any[]} */
		const seen = [];
		const nobody = (/** @type {any} */ user) => { seen.push(user); return false; };
		expect(platform.sendTo(nobody, 'walk', 'e', 1)).toBe(0);
		expect(platform.adviseReconnect({ windowMs: 10, close: false, filter: nobody })).toBe(0);
		expect(asked).toBe(0);
		// It is the object the application has.
		expect(seen.length).toBe(6);
		expect(seen.every((user, i) => user === known[i % 3])).toBe(true);

		let count = 0;
		expect(platform.sendTo(() => ++count === 2, 'walk', 'e', 1)).toBe(1);
		const got = () => clients.filter(({ frames }) => frames.some((/** @type {any} */ frame) => String(frame).includes('"walk"'))).length;
		await expect.poll(got).toBe(1);
		for (const client of clients) client.close();
		await expect.poll(() => wsConnections.size).toBe(0);
		expect(platform.sendTo(() => true, 'walk', 'e', 1)).toBe(0);
	});
});
