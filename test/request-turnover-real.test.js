// No Map or Set of the built server loses an entry with every request while it
// lives on: V8 would keep the finished requests alive through its old tables
// (src/runtime/utils/turnover-map.js). Counts what leaves each of them.

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { hasUWS, REAL_BOOT_BUDGET_MS, startRealRuntime } from './helpers/real-runtime.js';

const REQUESTS = 200;

/** Departures from each collection that was made since the test began, by the line that made it. @type {{ made: string, left: number }[]} */
const collections = [];

/** @param {any} Base */
const counted = (Base) => class extends Base {
	/** @type {any} */ record;
	constructor(/** @type {any[]} */ ...given) {
		super(...given);
		this.record = { made: String(new Error().stack).split('\n').slice(2, 4).map((line) => line.trim()).join(' '), left: 0 };
		collections.push(this.record);
	}
	delete(/** @type {any} */ key) {
		const was = super.delete(key);
		if (was) this.record.left++;
		return was;
	}
};

describe.runIf(hasUWS)('collections of the built server', () => {
	const { Map: PlainMap, Set: PlainSet } = globalThis;
	/** @type {any} */
	let server;
	beforeAll(async () => {
		globalThis.Map = counted(PlainMap);
		globalThis.Set = counted(PlainSet);
		server = await startRealRuntime();
	}, REAL_BOOT_BUDGET_MS);
	afterAll(async () => {
		await server?.stop();
		globalThis.Map = PlainMap;
		globalThis.Set = PlainSet;
	});

	it.each([
		['a page for one visitor', '/ssr-share?delay=0', undefined],
		['a public page, which may be shared', '/ssr-share?delay=0&cc=public', undefined],
		['a POST', '/ssr-echo', { method: 'POST', headers: { 'content-type': 'application/octet-stream' }, body: 'text' }]
	])('do not turn over with %s', async (_, path, init) => {
		expect(collections.length).toBeGreaterThan(10);
		for (const record of collections) record.left = 0;
		for (let i = 0; i < REQUESTS; i++) {
			const response = await fetch(server.httpUrl + path, init);
			expect(response.status).toBe(200);
			await response.arrayBuffer();
		}
		expect(collections.filter(({ left }) => left > REQUESTS / 2)).toEqual([]);
	});
});
